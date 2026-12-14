//! Bot reply texts (`docs/INBOX.md` section 12), English and Korean.

/// A reply language.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    En,
    Ko,
}

impl Lang {
    /// Primary subtag of a Telegram `language_code`: `ko` is Korean, anything else is `default`.
    #[must_use]
    pub fn pick(language_code: Option<&str>, default: Lang) -> Lang {
        let primary = language_code
            .and_then(|c| c.split(['-', '_']).next())
            .map(str::to_ascii_lowercase);
        match primary.as_deref() {
            Some("ko") => Lang::Ko,
            _ => default,
        }
    }

    /// `en` or `ko`; anything else is English.
    #[must_use]
    pub fn from_config(s: &str) -> Lang {
        if s.eq_ignore_ascii_case("ko") {
            Lang::Ko
        } else {
            Lang::En
        }
    }
}

/// Reply keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Key {
    Saved,
    SavedTarget,
    SavedNoticeMissingTarget,
    SavedNoticeBadGroup,
    Empty,
    NotText,
    QueueFull,
    PairOk,
    PairBadCode,
    PairRateLimited,
    PairNotAllowed,
    TooManyDevices,
    UnpairList,
    Unpaired,
    Help,
}

/// The text of `key` in `lang`. `PairOk` has a `{}` placeholder for the device name.
#[must_use]
pub fn text(key: Key, lang: Lang) -> &'static str {
    use Key::{
        Empty, Help, NotText, PairBadCode, PairNotAllowed, PairOk, PairRateLimited, QueueFull,
        Saved, SavedNoticeBadGroup, SavedNoticeMissingTarget, SavedTarget, TooManyDevices,
        UnpairList, Unpaired,
    };
    match (key, lang) {
        (Saved, Lang::En) => "Saved to your inbox.",
        (Saved, Lang::Ko) => "받은 편지함에 저장했습니다.",
        (SavedTarget, Lang::En) => "Saved. It will go to:",
        (SavedTarget, Lang::Ko) => "저장했습니다. 이곳에 넣습니다:",
        (SavedNoticeMissingTarget, Lang::En) => {
            "Saved to your inbox. No note was named after /add."
        }
        (SavedNoticeMissingTarget, Lang::Ko) => {
            "받은 편지함에 저장했습니다. /add 뒤에 노트 이름이 없습니다."
        }
        (SavedNoticeBadGroup, Lang::En) => "Saved to your inbox. The group name could not be read.",
        (SavedNoticeBadGroup, Lang::Ko) => {
            "받은 편지함에 저장했습니다. 그룹 이름을 읽을 수 없습니다."
        }
        (Empty, Lang::En) => "Nothing to save. Write the text on the lines after the command.",
        (Empty, Lang::Ko) => "저장할 내용이 없습니다. 명령 다음 줄에 내용을 쓰세요.",
        (NotText, Lang::En) => "Only text messages can be saved for now.",
        (NotText, Lang::Ko) => "지금은 텍스트 메시지만 저장할 수 있습니다.",
        (QueueFull, Lang::En) => "Your inbox is full. Open Postapad to sort it, then send again.",
        (QueueFull, Lang::Ko) => {
            "받은 편지함이 가득 찼습니다. Postapad에서 정리한 다음 다시 보내세요."
        }
        (PairOk, Lang::En) => "Paired with \u{201c}{}\u{201d}.",
        (PairOk, Lang::Ko) => "\u{201c}{}\u{201d}와 연결했습니다.",
        (PairBadCode, Lang::En) => "That code does not work. Make a new one in Postapad.",
        (PairBadCode, Lang::Ko) => "이 코드는 쓸 수 없습니다. Postapad에서 새 코드를 만드세요.",
        (PairRateLimited, Lang::En) => "Too many wrong codes. Try again in an hour.",
        (PairRateLimited, Lang::Ko) => "잘못된 코드가 너무 많습니다. 한 시간 뒤에 다시 하세요.",
        (PairNotAllowed, Lang::En) => "This bot does not accept new users.",
        (PairNotAllowed, Lang::Ko) => "이 봇은 새 사용자를 받지 않습니다.",
        (TooManyDevices, Lang::En) => "You already have 10 devices. Remove one with /unpair first.",
        (TooManyDevices, Lang::Ko) => "이미 기기가 10대입니다. 먼저 /unpair로 하나를 지우세요.",
        (UnpairList, Lang::En) => "Your devices (send /unpair <number> or /unpair all):",
        (UnpairList, Lang::Ko) => "연결된 기기 (/unpair <번호> 또는 /unpair all):",
        (Unpaired, Lang::En) => "Removed.",
        (Unpaired, Lang::Ko) => "연결을 해제했습니다.",
        (Help, Lang::En) => "Short usage: /add, /new, /pair, /unpair",
        (Help, Lang::Ko) => "사용법: /add, /new, /pair, /unpair",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_pick() {
        assert_eq!(Lang::pick(Some("ko-KR"), Lang::En), Lang::Ko);
        assert_eq!(Lang::pick(Some("KO"), Lang::En), Lang::Ko);
        assert_eq!(Lang::pick(Some("de"), Lang::En), Lang::En);
        assert_eq!(Lang::pick(None, Lang::Ko), Lang::Ko);
    }
}
