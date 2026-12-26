//! Splits T-SQL and Oracle SQL into words, numbers, quoted text and marks.
//!
//! Enough to tell what a statement starts with and which words are in it, past
//! comments and quotes, for the guards in mssql.rs and oracle.rs. Not a parser.

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Dialect {
    TSql,
    Oracle,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Word,
    /// A number and the word the server lets follow it without a space: `1select`.
    Number,
    /// A string, or a name in quotes or brackets.
    Quoted,
    Semicolon,
    /// Any other character, one at a time.
    Mark,
}

#[derive(Clone, Copy, Debug)]
pub struct Token<'a> {
    pub kind: Kind,
    pub text: &'a str,
    /// Byte offset in the statement.
    pub start: usize,
}

impl Token<'_> {
    pub fn end(&self) -> usize {
        self.start + self.text.len()
    }

    /// The word itself, or the word a number runs into.
    pub fn is(&self, word: &str) -> bool {
        let text = self.text.as_bytes();
        let word = word.as_bytes();
        match self.kind {
            Kind::Word => text.eq_ignore_ascii_case(word),
            Kind::Number => {
                text.len() > word.len()
                    && text[text.len() - word.len()..].eq_ignore_ascii_case(word)
            }
            _ => false,
        }
    }

    pub fn is_any(&self, words: &[&str]) -> bool {
        words.iter().any(|word| self.is(word))
    }
}

/// The rules were checked against SQL Server 2022 and Oracle 23.26, one character at
/// a time. In both, a quote is written twice inside its own kind and no backslash
/// escapes anything. In T-SQL a line comment ends at a line feed or a lone carriage
/// return, block comments nest, and names can be in brackets. In Oracle only a line
/// feed ends one, block comments do not nest, and there are q'[...]' strings.
///
/// Every keyword is ASCII and no other letter stands in for one, so anything outside
/// ASCII only separates here.
pub struct Scan<'a> {
    dialect: Dialect,
    sql: &'a str,
    at: usize,
}

impl<'a> Scan<'a> {
    pub fn new(dialect: Dialect, sql: &'a str) -> Self {
        Self {
            dialect,
            sql,
            at: 0,
        }
    }

    /// Every token, or none of them when the text does not hold together. The server
    /// refuses such a text whole, before it runs any of it.
    pub fn all_or_none(self) -> Vec<Token<'a>> {
        self.collect::<Result<Vec<_>, _>>().unwrap_or_default()
    }

    /// The first token that is not a semicolon.
    pub fn first(mut self) -> Option<Token<'a>> {
        self.find(|token| !matches!(token, Ok(t) if t.kind == Kind::Semicolon))
            .and_then(Result::ok)
    }

    fn is_word_byte(&self, b: u8) -> bool {
        b.is_ascii_alphanumeric()
            || matches!(b, b'_' | b'#' | b'$')
            || (b == b'@' && self.dialect == Dialect::TSql)
    }

    /// The end of quoted text that starts at `from`, past its closing mark.
    fn quoted(&self, from: usize, close: u8) -> Option<usize> {
        let bytes = self.sql.as_bytes();
        let mut at = from + 1;
        while at < bytes.len() {
            if bytes[at] != close {
                at += 1;
            } else if bytes.get(at + 1) == Some(&close) {
                at += 2;
            } else {
                return Some(at + 1);
            }
        }
        None
    }

    /// The same for Oracle's q'[...]', from its opening quote.
    fn q_quoted(&self, from: usize) -> Option<usize> {
        let mut chars = self.sql[from + 1..].char_indices();
        let (_, open) = chars.next()?;
        let close = match open {
            '[' => ']',
            '{' => '}',
            '<' => '>',
            '(' => ')',
            other => other,
        };
        let body = chars.as_str();
        let start = self.sql.len() - body.len();
        let mut end = String::from(close);
        end.push('\'');
        body.find(&end).map(|at| start + at + end.len())
    }

    fn block_comment(&self, from: usize) -> Option<usize> {
        let bytes = self.sql.as_bytes();
        let mut depth = 1;
        let mut at = from + 2;
        while at < bytes.len() {
            match (bytes[at], bytes.get(at + 1)) {
                (b'/', Some(b'*')) if self.dialect == Dialect::TSql => {
                    depth += 1;
                    at += 2;
                }
                (b'*', Some(b'/')) => {
                    depth -= 1;
                    at += 2;
                    if depth == 0 {
                        return Some(at);
                    }
                }
                _ => at += 1,
            }
        }
        None
    }

    fn take_to(&mut self, kind: Kind, end: usize) -> Token<'a> {
        let start = self.at;
        self.at = end;
        Token {
            kind,
            text: &self.sql[start..end],
            start,
        }
    }

    fn quoted_token(&mut self, end: Option<usize>) -> Result<Token<'a>, &'static str> {
        match end {
            Some(end) => Ok(self.take_to(Kind::Quoted, end)),
            None => {
                self.at = self.sql.len();
                Err("a string or name that is not closed")
            }
        }
    }
}

impl<'a> Iterator for Scan<'a> {
    /// An error when quoted text or a comment has no end. Nothing follows it.
    type Item = Result<Token<'a>, &'static str>;

    fn next(&mut self) -> Option<Self::Item> {
        let bytes = self.sql.as_bytes();
        while self.at < bytes.len() {
            let at = self.at;
            let byte = bytes[at];
            match byte {
                0..=b' ' => self.at += 1,
                b'-' if bytes.get(at + 1) == Some(&b'-') => {
                    let lone_return = self.dialect == Dialect::TSql;
                    self.at = bytes[at..]
                        .iter()
                        .position(|b| *b == b'\n' || (*b == b'\r' && lone_return))
                        .map_or(bytes.len(), |end| at + end);
                }
                b'/' if bytes.get(at + 1) == Some(&b'*') => match self.block_comment(at) {
                    Some(end) => self.at = end,
                    None => {
                        self.at = bytes.len();
                        return Some(Err("a comment that is not closed"));
                    }
                },
                b'\'' | b'"' => {
                    let end = self.quoted(at, byte);
                    return Some(self.quoted_token(end));
                }
                b'[' if self.dialect == Dialect::TSql => {
                    let end = self.quoted(at, b']');
                    return Some(self.quoted_token(end));
                }
                b';' => return Some(Ok(self.take_to(Kind::Semicolon, at + 1))),
                _ if self.is_word_byte(byte) => {
                    let end = bytes[at..]
                        .iter()
                        .position(|b| !self.is_word_byte(*b))
                        .map_or(bytes.len(), |end| at + end);
                    if self.dialect == Dialect::Oracle && bytes.get(end) == Some(&b'\'') {
                        let word = self.sql[at..end].to_ascii_lowercase();
                        if word == "q" || word == "nq" {
                            let end = self.q_quoted(end);
                            return Some(self.quoted_token(end));
                        }
                    }
                    let kind = if byte.is_ascii_digit() || byte == b'$' {
                        Kind::Number
                    } else {
                        Kind::Word
                    };
                    return Some(Ok(self.take_to(kind, end)));
                }
                _ if byte.is_ascii() => return Some(Ok(self.take_to(Kind::Mark, at + 1))),
                // Past the whole character, so that the next slice starts at one.
                _ => {
                    self.at += 1;
                    while !self.sql.is_char_boundary(self.at) {
                        self.at += 1;
                    }
                }
            }
        }
        None
    }
}

/// The 1-based character offset of a byte offset, which is how the app marks an
/// error in the text.
pub fn char_offset(sql: &str, byte: usize) -> usize {
    sql.char_indices().take_while(|(at, _)| *at < byte).count() + 1
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(dialect: Dialect, sql: &str) -> Vec<&str> {
        let tokens = Scan::new(dialect, sql).all_or_none();
        tokens.iter().map(|t| t.text).collect()
    }

    fn unclosed(dialect: Dialect, sql: &str) -> bool {
        matches!(Scan::new(dialect, sql).last(), Some(Err(_)))
    }

    #[test]
    fn t_sql_is_split_as_the_server_does() {
        let words = |sql| words(Dialect::TSql, sql);
        assert_eq!(
            words("select [a]]b], \"c\"\"d\", 'it''s; ' from @t;"),
            [
                "select",
                "[a]]b]",
                ",",
                "\"c\"\"d\"",
                ",",
                "'it''s; '",
                "from",
                "@t",
                ";"
            ]
        );
        // Block comments nest, and a line comment ends at either kind of line end.
        assert_eq!(words("a /* b /* c */ d */ e"), ["a", "e"]);
        assert_eq!(words("a -- b\rc\n--d\ne"), ["a", "c", "e"]);
        // Everything the server takes for a space, and nothing is left of it.
        assert_eq!(
            words("a\u{a0}b\u{2003}c\u{200b}d\u{3000}e\u{1}f\u{85}g"),
            ["a", "b", "c", "d", "e", "f", "g"]
        );
        // No backslash escapes, and text without an end is no text at all.
        assert_eq!(words(r"'\' drop"), [r"'\'", "drop"]);
        for open in ["'a", "\"a", "[a", "/* a", "/* /* a */", "'a''"] {
            assert!(words(open).is_empty(), "{open}");
            assert!(unclosed(Dialect::TSql, open), "{open}");
        }
    }

    #[test]
    fn oracle_is_split_as_the_server_does() {
        let words = |sql| words(Dialect::Oracle, sql);
        assert_eq!(words("a /* b /* c */ d"), ["a", "d"]);
        assert_eq!(words("a -- b\rc\nd"), ["a", "d"]);
        assert_eq!(words("t@link [1]"), ["t", "@", "link", "[", "1", "]"]);
        assert_eq!(
            words("q'[it's; ]' Nq'!a'!' q'\u{e9}b\u{e9}' x'ab' aq'c'"),
            [
                "q'[it's; ]'",
                "Nq'!a'!'",
                "q'\u{e9}b\u{e9}'",
                "x",
                "'ab'",
                "aq",
                "'c'"
            ]
        );
        for open in ["q'[a'", "q'", "'a", "\"a", "/* a"] {
            assert!(unclosed(Dialect::Oracle, open), "{open}");
        }
    }

    #[test]
    fn a_number_does_not_hide_the_word_after_it() {
        let last = |sql| Scan::new(Dialect::TSql, sql).last().unwrap().unwrap();
        for sql in [
            "1select",
            "1e5SELECT",
            "0x1Fselect",
            "$1select",
            "\u{a3}1select",
        ] {
            assert!(last(sql).is("SELECT"), "{sql}");
        }
        for sql in ["preselect", "@select", "#select", "[select]", "'select'"] {
            assert!(!last(sql).is("SELECT"), "{sql}");
        }
    }

    #[test]
    fn offsets_count_characters() {
        assert_eq!(char_offset("\u{e9}\u{1f600}b", 0), 1);
        assert_eq!(char_offset("\u{e9}\u{1f600}b", 2), 2);
        assert_eq!(char_offset("\u{e9}\u{1f600}b", 6), 3);
    }
}
