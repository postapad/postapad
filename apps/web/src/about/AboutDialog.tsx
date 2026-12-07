import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { DesktopInfo } from "@postapad/core";
import ossList from "virtual:oss-list";
import { t, useLang } from "../i18n";
import { openLicenses } from "../desktop/licenses-state";
import { networkFetch } from "../net/network";
import { getPlatform } from "../platform";
import { readCurrentMeta, readCurrentVersion } from "../update/check";
import {
  APP_NAME,
  DEVELOPER,
  ISSUES_URL,
  LICENSE_NAME,
  LICENSE_URL,
  NOTICES_FILE,
  SOURCE_URL,
  WEBSITE_URL,
} from "./constants";
import { commitLink, desktopFacts, displayVersion, formatBuildTime } from "./info";
import { openIssueForm } from "../report/commands";
import { setAboutOpen, useAboutOpen } from "./state";

/** A link that always opens outside the app window (never navigates it). */
function Ext({ href, children }: { href: string; children: ComponentChildren }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => {
        e.preventDefault();
        void getPlatform().openExternal(href);
      }}
    >
      {children}
    </a>
  );
}

function Row({ label, id, children }: { label: string; id: string; children: ComponentChildren }) {
  return (
    <div class="about-row">
      <dt>{label}</dt>
      <dd data-testid={`about-${id}`}>{children}</dd>
    </div>
  );
}

/** Help > About Postapad…: who makes it, which version runs, and the open-source pieces inside. */
export function AboutDialog() {
  useLang();
  const open = useAboutOpen();
  const ref = useRef<HTMLDialogElement>(null);
  const desktop = getPlatform().desktop;
  const [info, setInfo] = useState<DesktopInfo | null>(null);
  const [notices, setNotices] = useState<string | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  useEffect(() => {
    if (!open || !desktop) return;
    let live = true;
    desktop.info().then(
      (i) => live && setInfo(i),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [open, desktop]);

  const noticesUrl = `${import.meta.env.BASE_URL}${NOTICES_FILE}`;
  const showNotices = (): void => {
    // The desktop app cannot open its own files in a browser: show the text here instead.
    void networkFetch(new URL(noticesUrl, document.baseURI))
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then(setNotices, () =>
        setNotices(t("about.noticesFailed", "The notices could not be loaded.")),
      );
  };

  const meta = open ? readCurrentMeta() : null;
  const commit = meta ? commitLink(meta.commit) : null;
  const built = meta ? formatBuildTime(meta.built) : "";
  const facts = info ? desktopFacts(info) : null;

  return (
    <dialog
      ref={ref}
      class="dialog about-dialog"
      data-testid="about-dialog"
      aria-labelledby="about-title"
      onClose={() => setAboutOpen(false)}
    >
      {open && (
        <div class="dialog-body">
          <div class="about-head">
            <img
              class="about-icon"
              src={`${import.meta.env.BASE_URL}icons/icon.svg`}
              alt=""
              width="48"
              height="48"
            />
            <h2 id="about-title">{APP_NAME}</h2>
          </div>
          <dl class="about-list">
            <Row label={t("about.developer", "Developer")} id="developer">
              {DEVELOPER}
            </Row>
            <Row label={t("about.website", "Website")} id="website">
              <Ext href={WEBSITE_URL}>{WEBSITE_URL}</Ext>
            </Row>
            <Row label={t("about.source", "Source")} id="source">
              <Ext href={SOURCE_URL}>{SOURCE_URL}</Ext>
            </Row>
            <Row label={t("about.licence", "Licence")} id="licence">
              <Ext href={LICENSE_URL}>{LICENSE_NAME}</Ext>
            </Row>
            <Row label={t("about.version", "Version")} id="version">
              {displayVersion(readCurrentVersion())}
            </Row>
            {built && (
              <Row label={t("about.built", "Build time")} id="built">
                {built}
              </Row>
            )}
            {commit && (
              <Row label={t("about.commit", "Commit")} id="commit">
                <Ext href={commit.url}>{commit.short}</Ext>
              </Row>
            )}
            {facts && (
              <>
                <Row label={t("about.desktop", "Desktop app")} id="desktop">
                  {facts.shell}
                </Row>
                <Row label={t("about.engine", "Storage engine")} id="engine">
                  {facts.engine}
                </Row>
                <Row label={t("about.electron", "Electron")} id="electron">
                  {facts.electron}
                </Row>
                <Row label={t("about.system", "System")} id="system">
                  {facts.system}
                </Row>
              </>
            )}
          </dl>
          <p>
            <a
              href={ISSUES_URL}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                e.preventDefault();
                void openIssueForm("bug");
              }}
            >
              {t("about.report", "Report a problem")}
            </a>
          </p>
          <p class="dialog-note">
            {t(
              "about.privacy",
              "Your notes stay on this device. Nothing is sent anywhere unless you turn on a feature that does, such as AI, sync or link previews.",
            )}
          </p>
          <h3>{t("about.oss", "Open-source software")}</h3>
          <div class="about-oss" tabIndex={0}>
            <table data-testid="about-oss">
              <thead>
                <tr>
                  <th>{t("about.oss.name", "Package")}</th>
                  <th>{t("about.oss.version", "Version")}</th>
                  <th>{t("about.oss.licence", "Licence")}</th>
                </tr>
              </thead>
              <tbody>
                {ossList.map((p) => (
                  <tr key={`${p.name}@${p.version}`}>
                    <td>{p.name}</td>
                    <td>{p.version}</td>
                    <td>{p.license}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p>
            {desktop ? (
              <button type="button" class="btn" data-testid="about-notices" onClick={showNotices}>
                {t("about.notices", "Full licence texts (THIRD_PARTY_NOTICES.txt)")}
              </button>
            ) : (
              <a href={noticesUrl} target="_blank" rel="noopener" data-testid="about-notices">
                {t("about.notices", "Full licence texts (THIRD_PARTY_NOTICES.txt)")}
              </a>
            )}
          </p>
          {notices !== null && (
            <pre class="licenses-text" tabIndex={0} data-testid="about-notices-text">
              {notices}
            </pre>
          )}
          <div class="dialog-actions">
            {desktop && (
              <button
                type="button"
                class="btn"
                data-testid="about-rust-licences"
                onClick={() => {
                  setAboutOpen(false);
                  void openLicenses();
                }}
              >
                {t("about.rustLicences", "Desktop program licences…")}
              </button>
            )}
            <button
              type="button"
              class="btn"
              data-testid="about-close"
              onClick={() => setAboutOpen(false)}
            >
              {t("about.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
