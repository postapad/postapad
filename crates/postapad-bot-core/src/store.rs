//! Durable storage: a small index file (everything but the envelopes) and one file per sealed envelope.
//!
//! One writer thread applies batches in the order they were queued, so the on-disk order is the order of the
//! state changes. A batch writes new envelope files first, then the index, then removes envelope files that
//! are gone, so a crash leaves either the old or the new state (plus unreferenced files that the next start
//! removes). Files are created with mode 0600 on unix and flushed (file and directory) before the rename
//! counts.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, Sender, channel};

use crate::state::{STATE_VERSION, State};
use crate::util::{base64_encode, is_ulid};

/// What one state change writes.
pub struct Batch {
    pub index: Vec<u8>,
    pub writes: Vec<(String, Vec<u8>)>,
    pub deletes: Vec<String>,
}

struct Job {
    batch: Batch,
    done: Sender<io::Result<()>>,
}

pub struct Store {
    broken: std::sync::atomic::AtomicBool,
    tx: Mutex<Sender<Job>>,
}

fn env_dir(index: &Path) -> PathBuf {
    let mut name = index
        .file_name()
        .map(std::ffi::OsString::from)
        .unwrap_or_default();
    name.push(".envelopes");
    index.with_file_name(name)
}

/// Writes `bytes` to a temporary file, flushes it, renames it over `path` and flushes the directory.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut tmp_name = path
        .file_name()
        .map(std::ffi::OsString::from)
        .unwrap_or_default();
    tmp_name.push(".tmp");
    let tmp = path.with_file_name(tmp_name);
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp, path)?;
    #[cfg(unix)]
    if let Some(dir) = path.parent() {
        fs::File::open(dir)?.sync_all()?;
    }
    Ok(())
}

fn apply(dir: &Path, index: &Path, carry: &mut Batch, batch: Batch) -> io::Result<()> {
    let mut writes = std::mem::take(&mut carry.writes);
    writes.extend(batch.writes);
    let mut deletes = std::mem::take(&mut carry.deletes);
    deletes.extend(batch.deletes);
    let run = || -> io::Result<()> {
        for (id, bytes) in &writes {
            write_atomic(&dir.join(format!("{id}.env")), bytes)?;
        }
        write_atomic(index, &batch.index)?;
        for id in &deletes {
            match fs::remove_file(dir.join(format!("{id}.env"))) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
        Ok(())
    };
    let r = run();
    if r.is_err() {
        // Retry the files with the next batch; the index of that batch is newer anyway.
        carry.writes = writes;
        carry.deletes = deletes;
    }
    r
}

impl Store {
    /// Opens (creating) the storage next to `index_path` and loads the state. A state file that cannot be
    /// read is moved aside (`.corrupt-<seconds>`) and the host starts empty; the message names no secret.
    pub fn open(index_path: &Path) -> io::Result<(Store, State)> {
        let dir = env_dir(index_path);
        fs::create_dir_all(&dir)?;
        #[allow(clippy::single_match_else)] // the unreadable case has a long body
        let mut state = match fs::read(index_path) {
            Ok(bytes) => match serde_json::from_slice::<State>(&bytes) {
                Ok(s) => s,
                Err(_) => {
                    let secs = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map_or(0, |d| d.as_secs());
                    let mut name = index_path
                        .file_name()
                        .map(std::ffi::OsString::from)
                        .unwrap_or_default();
                    name.push(format!(".corrupt-{secs}"));
                    let aside = index_path.with_file_name(name);
                    fs::rename(index_path, &aside)?;
                    eprintln!(
                        "postapad-bot: the state file could not be read; moved it to {} and starting empty",
                        aside.display()
                    );
                    State::default()
                }
            },
            Err(e) if e.kind() == io::ErrorKind::NotFound => State::default(),
            Err(e) => return Err(e),
        };
        state.version = STATE_VERSION;
        // Load the envelopes the index names; drop entries whose file is missing.
        let mut known = std::collections::BTreeSet::new();
        let mut lost = 0usize;
        for u in state.users.values_mut() {
            u.queue
                .retain_mut(|m| match fs::read(dir.join(format!("{}.env", m.id))) {
                    Ok(bytes) if is_ulid(&m.id) => {
                        m.size = bytes.len();
                        m.envelope = base64_encode(&bytes);
                        known.insert(m.id.clone());
                        true
                    }
                    _ => {
                        lost += 1;
                        false
                    }
                });
        }
        if lost > 0 {
            eprintln!(
                "postapad-bot: {lost} queued message(s) had no envelope file and were dropped"
            );
        }
        // Remove envelope files nothing refers to (a crash between the envelope and the index write).
        for entry in fs::read_dir(&dir)?.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let orphan = match name.strip_suffix(".env") {
                Some(id) => !known.contains(id),
                None => name.rsplit('.').next() == Some("tmp"),
            };
            if orphan {
                let _ = fs::remove_file(entry.path());
            }
        }
        let (tx, rx) = channel::<Job>();
        let index = index_path.to_path_buf();
        std::thread::spawn(move || {
            let mut carry = Batch {
                index: Vec::new(),
                writes: Vec::new(),
                deletes: Vec::new(),
            };
            for job in rx {
                let r = apply(&dir, &index, &mut carry, job.batch);
                let _ = job.done.send(r);
            }
        });
        Ok((
            Store {
                broken: std::sync::atomic::AtomicBool::new(false),
                tx: Mutex::new(tx),
            },
            state,
        ))
    }

    /// Queues a batch. The result arrives when it is on disk.
    /// Makes every later batch fail (tests of the error paths).
    pub fn break_for_test(&self) {
        self.broken.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn submit(&self, batch: Batch) -> Receiver<io::Result<()>> {
        let (done, rx) = channel();
        if self.broken.load(std::sync::atomic::Ordering::SeqCst) {
            let _ = done.send(Err(io::Error::other("storage is broken (test)")));
            return rx;
        }
        let tx = self
            .tx
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if tx
            .send(Job {
                batch,
                done: done.clone(),
            })
            .is_err()
        {
            let _ = done.send(Err(io::Error::other("the storage thread stopped")));
        }
        rx
    }
}
