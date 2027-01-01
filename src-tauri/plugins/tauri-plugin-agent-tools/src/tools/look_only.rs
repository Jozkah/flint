//! Whether a command line can only look at things, judged for one question:
//! could it change a file, or start a program that is not named in it?
//!
//! The guards for `.git`, for files that run code later and for the agent's own
//! folder judge a line by the words in it. That refused `grep -rn x
//! --exclude-dir=.git .`, `cat .pre-commit-config.yaml` and `grep '.*' a.txt`,
//! which touch nothing. A line that passes here may name such a file, and a
//! wildcard in its quotes is text, since no shell reads the quotes again.
//!
//! This is not [`super::readonly_shell`], which decides what runs without a
//! question and therefore also holds a line to the project and away from
//! credentials. Passing here answers neither; every other rule still applies.
//!
//! Only a line that is written out in full is read: known programs, `|`, `&&`,
//! `||`, `;`, quotes and wildcards. No variable, substitution, assignment,
//! loop, comment, continued line or file redirect. Each of those can turn a
//! harmless word into an option that writes, and a reader that tried to follow
//! them had a dozen holes. What is not read makes the answer "no", and the
//! guards then judge the line as before. Keep it that way when adding to it.

use std::path::Path;

/// Longest line considered.
const MAX_LEN: usize = 8_000;

/// One word as the shell will see it, quotes removed.
#[derive(Default)]
struct Word {
    text: String,
    /// Holds a wildcard the shell expands.
    wild: bool,
    /// Any of it was quoted or escaped.
    quoted: bool,
    /// `text` as a pattern, in which quoted wildcards stand for themselves.
    pattern: String,
}

impl Word {
    fn push(&mut self, c: char) {
        self.text.push(c);
        self.pattern.push_str(&glob::Pattern::escape(c.encode_utf8(&mut [0; 4])));
    }
}

/// The patterns by which a line would find files, when the line can only look;
/// `None` when it might do more, or when that cannot be told.
///
/// For a shell that starts with the line. In one that is kept between calls an
/// earlier line may have given `grep` another meaning.
pub fn look_only(command: &str) -> Option<Vec<String>> {
    // On Windows a sandboxed line runs in PowerShell also where bash is
    // installed, and `"a\"; rm b; echo \"c"` is one string only to bash.
    if !cfg!(unix) || !quotes_like_bash(&crate::tools::proc::shell().program) {
        return None;
    }
    patterns(command)
}

/// Whether the shell reads quotes the way they are read here. The user can name
/// any shell, and in fish `'x\''` is not the end of a string.
fn quotes_like_bash(program: &Path) -> bool {
    program.file_name().and_then(|n| n.to_str()).is_some_and(|name| matches!(name, "bash" | "sh" | "dash"))
}

/// Whether the line hands what one command prints to another as the names of files.
/// A wildcard in quotes is no text there: `grep '.j*n' | xargs cat` reads what it
/// finds. The patterns of [`look_only`] do not say so.
pub fn hands_on_names(command: &str) -> bool {
    segments(command).is_none_or(|all| all.iter().any(|words| words.first().is_some_and(|w| w.text == "xargs")))
}

fn patterns(command: &str) -> Option<Vec<String>> {
    if command.len() > MAX_LEN {
        return None;
    }
    let mut wildcards = Vec::new();
    for words in segments(command)? {
        if !only_looks(&words) {
            return None;
        }
        // These find files by a pattern themselves, quoted or not.
        let finds = words.first().is_some_and(|w| matches!(w.text.as_str(), "find" | "git" | "rg"));
        for word in words {
            if word.wild {
                wildcards.push(word.pattern);
            } else if finds && word.text.contains(['*', '?', '[']) {
                // They read a `\` in it, and git `:(glob)` before it.
                wildcards.extend(word.text.replace('\\', "").split(')').map(String::from));
            }
        }
    }
    Some(wildcards)
}

/// The words of each command of the line, or `None` when it holds anything
/// that is not read here.
fn segments(command: &str) -> Option<Vec<Vec<Word>>> {
    // The shell takes `\` and a line break out before it reads anything, also
    // between `$` and `(`.
    if command.contains("\\\n") {
        return None;
    }
    let chars: Vec<char> = command.chars().collect();
    let (mut out, mut words) = (Vec::new(), Vec::new());
    let mut word: Option<Word> = None;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        i += 1;
        match c {
            ' ' | '\t' => words.extend(word.take()),
            ';' | '\n' => {
                words.extend(word.take());
                out.push(std::mem::take(&mut words));
            }
            '|' | '&' => {
                // `&&`, `||` and `|`; a lone `&` and `|&` are not read.
                if chars.get(i) == Some(&c) {
                    i += 1;
                } else if c == '&' || chars.get(i) == Some(&'&') {
                    return None;
                }
                words.extend(word.take());
                out.push(std::mem::take(&mut words));
            }
            '>' => {
                // Only `>/dev/null` and `2>&1`, with the number before them.
                // A quoted number is an argument.
                if word.take().is_some_and(|fd| fd.quoted || !matches!(fd.text.as_str(), "1" | "2")) {
                    return None;
                }
                let rest: String = chars[i..].iter().take(12).collect();
                let target = ["&1", "&2", "/dev/null", " /dev/null"].iter().find(|t| rest.starts_with(**t))?;
                i += target.len();
                if !chars.get(i).is_none_or(|c| matches!(c, ' ' | '\t' | '\n' | ';' | '|' | '&')) {
                    return None;
                }
            }
            '\'' => {
                let word = word.get_or_insert_with(Word::default);
                word.quoted = true;
                loop {
                    let q = *chars.get(i)?;
                    i += 1;
                    if q == '\'' {
                        break;
                    }
                    word.push(q);
                }
            }
            '"' => {
                let word = word.get_or_insert_with(Word::default);
                word.quoted = true;
                loop {
                    let q = *chars.get(i)?;
                    i += 1;
                    match q {
                        '"' => break,
                        '`' => return None,
                        // A `$` that ends a pattern is a `$`.
                        '$' if !matches!(chars.get(i), Some('"' | ' ' | '|' | '/' | '\\')) => return None,
                        '\\' => {
                            let next = *chars.get(i)?;
                            i += 1;
                            if !matches!(next, '"' | '\\' | '$' | '`') {
                                word.push('\\');
                            }
                            word.push(next);
                        }
                        q => word.push(q),
                    }
                }
            }
            '\\' => {
                let next = *chars.get(i)?;
                i += 1;
                let word = word.get_or_insert_with(Word::default);
                word.quoted = true;
                word.push(next);
            }
            '*' | '?' => {
                let word = word.get_or_insert_with(Word::default);
                word.wild = true;
                word.text.push(c);
                // `**` is `*` to the shell and an error to the matcher.
                if c != '*' || !word.pattern.ends_with('*') {
                    word.pattern.push(c);
                }
            }
            // As in `HEAD~1`. At the start of a word, or behind `=` or `:`, it is
            // someone's home folder.
            '~' if word.as_ref().is_some_and(|w| w.text.ends_with(|c: char| c.is_ascii_alphanumeric())) => {
                word.get_or_insert_with(Word::default).push(c);
            }
            // `[` too: a shell reads more in it than the pattern matcher does.
            '$' | '`' | '(' | ')' | '{' | '}' | '[' | ']' | '<' | '!' | '#' | '~' => return None,
            c if !c.is_ascii() || c.is_ascii_control() => return None,
            c => word.get_or_insert_with(Word::default).push(c),
        }
    }
    words.extend(word.take());
    out.push(words);
    Some(out)
}

fn only_looks(words: &[Word]) -> bool {
    let Some((program, args)) = words.split_first() else { return true };
    let texts: Vec<&str> = args.iter().map(|a| a.text.as_str()).collect();
    let flags = || texts.iter().filter(|a| a.starts_with('-') && a.len() > 1);
    match program.text.as_str() {
        known if takes_any(known) => true,
        "xargs" => xargs(&texts),
        // `-v` and `%n` set a variable, and with `PATH` what the next command starts.
        // A wildcard could find a file of that name.
        "printf" => args.first().is_some_and(|format| {
            let plain = format.text.replace("%%", "").replace("%s", "");
            !format.wild && !format.text.starts_with('-') && !plain.contains('%')
        }),
        // These have one, and a wildcard could find a file of that name.
        _ if args.iter().any(|a| a.wild) => false,
        "sort" => flags().all(|a| !a.starts_with("--") && !a.contains(['o', 'T', 'S'])),
        // The second file is the one it writes. On some systems whatever
        // follows the first file is one, so the file has to come last.
        "uniq" => texts.iter().rev().skip(1).all(|a| a.starts_with('-') && a.len() > 1 && !a.starts_with("--")),
        "diff" => flags().all(|a| !a.starts_with("--p") && (a.starts_with("--") || !a.contains('l'))),
        "rg" => flags().all(|a| {
            if a.starts_with("--") {
                !["--pre", "--search-zip", "--hostname-bin"].iter().any(|bad| a.starts_with(bad))
            } else {
                !a.contains('z')
            }
        }),
        "find" => {
            flags().all(|a| !["-exec", "-ok", "-delete", "-fprint", "-fls"].iter().any(|bad| a.starts_with(bad)))
        }
        "sed" => sed(&texts),
        "awk" => awk(&texts),
        "git" => git(&texts),
        _ => false,
    }
}

/// Programs that have no option that writes or runs anything, so any file name
/// will do.
fn takes_any(program: &str) -> bool {
    matches!(
        program,
        "cat" | "head" | "tail" | "wc" | "cut" | "tr" | "nl" | "od" | "cmp" | "comm" | "paste" | "fold" | "rev" | "tac"
            | "basename" | "dirname" | "realpath" | "readlink" | "stat" | "du" | "md5sum" | "sha256sum" | "echo" | "true"
            | "false" | "cd" | "pwd" | "ls" | "jq" | "seq" | "grep" | "egrep" | "fgrep"
    )
}

/// Starts one of the programs for which any argument will do, since what it adds to
/// them is not in the line. Only options that say how the names are cut up.
fn xargs(args: &[&str]) -> bool {
    let mut args = args.iter();
    let number = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    while let Some(arg) = args.next() {
        let Some(option) = arg.strip_prefix('-') else { return takes_any(arg) };
        let counted = option.trim_start_matches(['0', 'r']);
        match counted.strip_prefix(['n', 'P', 'L']) {
            Some("") if args.next().is_some_and(|n| number(n)) => {}
            Some(n) if number(n) => {}
            None if counted.is_empty() && !option.is_empty() || matches!(option, "-null" | "-no-run-if-empty") => {}
            _ => return false,
        }
    }
    // By itself it puts what it reads on one line.
    true
}

fn sed(args: &[&str]) -> bool {
    let has_e = args.iter().any(|a| matches!(*a, "-e" | "-ne"));
    let mut scripts = 0;
    let mut i = 0;
    while let Some(arg) = args.get(i) {
        i += 1;
        let script = match *arg {
            "-n" | "-E" | "-r" | "-s" | "-u" | "-nE" | "-En" | "-nr" | "-rn" => continue,
            "-e" | "-ne" => {
                i += 1;
                args.get(i - 1).copied().unwrap_or("")
            }
            a if a.starts_with('-') && a.len() > 1 => return false,
            // On some systems options end at the first file, which is the
            // script then, whatever `-e` says after it.
            _ if has_e && scripts == 0 => return false,
            a if scripts == 0 => a,
            _ => continue,
        };
        scripts += 1;
        if !sed_script(script) {
            return false;
        }
    }
    scripts > 0
}

/// Only printing, deleting, quitting and replacing, without the forms that
/// write a file (`w`) or run a command (`e`).
fn sed_script(script: &str) -> bool {
    let chars: Vec<char> = script.chars().collect();
    let ends = |i: usize| chars.get(i).is_none_or(|c| matches!(c, ' ' | ';' | '\n'));
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            ' ' | ';' | '\n' | ',' | '$' | '!' | '0'..='9' | '+' | '~' => i += 1,
            '/' => match sed_part(&chars, i + 1, '/') {
                Some(end) => i = end,
                None => return false,
            },
            'p' | 'd' | 'q' | '=' if ends(i + 1) => i += 1,
            's' => {
                let Some(&delim) = chars.get(i + 1).filter(|c| matches!(c, '/' | ',' | '|' | '#' | ':' | '@' | '%')) else {
                    return false;
                };
                let end = sed_part(&chars, i + 2, delim).and_then(|middle| sed_part(&chars, middle, delim));
                let Some(end) = end else { return false };
                i = end;
                while chars.get(i).is_some_and(|c| matches!(c, 'g' | 'p' | 'I' | 'i' | '0'..='9')) {
                    i += 1;
                }
                if !ends(i) {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

/// Where the pattern or replacement that starts at `i` ends. `sed` versions
/// differ on a delimiter in `[...]`, so a part that holds one, or a set that is
/// not plain, is not read.
fn sed_part(chars: &[char], mut i: usize, delim: char) -> Option<usize> {
    while let Some(&c) = chars.get(i) {
        i += 1;
        match c {
            '\n' => return None,
            '\\' => i += 1,
            '[' => {
                i += usize::from(chars.get(i) == Some(&'^'));
                // First in a set, a `]` is a member of it.
                i += usize::from(chars.get(i) == Some(&']'));
                loop {
                    let member = *chars.get(i)?;
                    i += 1;
                    match member {
                        ']' => break,
                        '[' | '\\' | '\n' => return None,
                        m if m == delim => return None,
                        _ => {}
                    }
                }
            }
            c if c == delim => return Some(i),
            _ => {}
        }
    }
    None
}

/// A program that neither runs a command nor writes a file.
fn awk(args: &[&str]) -> bool {
    let mut i = 0;
    while let Some(a) = args.get(i).filter(|a| a.starts_with('-')) {
        match *a {
            "-F" | "-v" => i += 2,
            a if a.starts_with("-F") || a.starts_with("-v") => i += 1,
            _ => return false,
        }
    }
    let Some(program) = args.get(i) else { return false };
    // `>` sends output to a file only after `print` or `printf`.
    let printed = program.find("print").map_or("", |at| &program[at..]);
    !["system", "getline", "@"].iter().any(|bad| program.contains(bad))
        && !program.replace("||", "").contains('|')
        && !printed.contains('>')
        && args[i + 1..].iter().all(|a| !a.starts_with('-'))
}

fn git(args: &[&str]) -> bool {
    let mut args = args;
    loop {
        match args.first() {
            Some(&"--no-pager") => args = &args[1..],
            Some(&"-C") => args = args.get(2..).unwrap_or(&[]),
            _ => break,
        }
    }
    let Some((sub, rest)) = args.split_first() else { return false };
    let known = matches!(
        *sub,
        "status" | "log" | "diff" | "show" | "rev-parse" | "ls-files" | "ls-tree" | "blame" | "grep" | "cat-file" | "shortlog"
            | "describe" | "merge-base" | "rev-list" | "for-each-ref"
    );
    known
        // Checking a signature starts gpg.
        && !rest.iter().any(|a| a.contains("%G") || a.contains("%(signature"))
        && rest.iter().filter(|a| a.starts_with('-') && a.len() > 1).all(|a| {
            if !a.starts_with("--") {
                // `git grep -nOless`: a pager, also behind other letters.
                return *sub != "grep" || !a.contains('O');
            }
            // git takes a long option by its first letters too.
            let name = a.split('=').next().unwrap_or(a);
            *a == "--"
                || ![
                    "--output",
                    "--open-files-in-pager",
                    "--ext-diff",
                    "--textconv",
                    "--filters",
                    "--exec",
                    "--show-signature",
                ]
                .iter()
                .any(|bad| bad.starts_with(name) || a.starts_with(bad))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn looks(command: &str) -> bool {
        patterns(command).is_some()
    }

    #[test]
    fn lines_that_only_look() {
        for command in [
            "grep -rn hi --exclude-dir=.git --exclude-dir=target . | head -5",
            "cat .pre-commit-config.yaml; ls .github 2>/dev/null",
            "cd app && git log --oneline -4 && git status --short | head",
            "git log --format='%h %s' v1..HEAD | grep -iE 'drop |keep .* opt-in' | awk '!s[substr($0,16)]++' | cut -c1-135",
            r#"grep -n "for .* in \|def " a.py | sed -n 1,8p"#,
            r"grep -a x a.log | sed -E 's/.*id=([0-9]+) n=[0-9]+/slot \1/' | tail -12",
            "sed -n '/^def /,/^$/p' a.py",
            "awk -F: '$1>840 && $1<930' a.txt",
            "awk 'NR>10{print $1}' a.txt",
            "git grep -n x -- docs .pre-commit-config.yaml .github 2>&1",
            "git -C sub --no-pager diff --stat main -- src",
            "sort -u a | uniq -c | sort -rn",
            "find . -name '*.git' -not -path './.git/*'",
            r#"grep "x$" *.md"#,
            "git log -S'FOO' --oneline",
            "uniq -c a; uniq -d",
            "sed -n -e 1p -e '/x/p' a b",
            "git show --stat HEAD~1 HEAD^ 2>&1 | head -3; cat .git 2>/dev/null | head -2",
            r"find /w/app -type f -not -path '*/.git/*' -print0 | xargs -0 grep -ilE 'V4\.1|YAML' 2>/dev/null",
            "git ls-files | xargs wc -l | sort -rn | head; git ls-files -z | xargs -0rn 50 -P4 cat | wc -c",
            r"printf '%s\n' 'Config:'; cat .git/config",
            "ls | xargs; ls | xargs -n1 basename; ls | xargs --no-run-if-empty -L 1 ls -d",
        ] {
            assert!(looks(command), "{command}");
        }
    }

    #[test]
    fn lines_that_may_do_more() {
        for command in [
            "printf -v PATH ./bin; cat a",
            "printf -vPATH ./bin; cat a",
            "printf ?vPATH bin; cat .git/config",
            "printf ?n PATH; cat .git/config",
            "printf ?va* x; cat .git/config",
            "printf *; cat a",
            "printf '%%%n' PATH; cat a",
            "printf '%%sn%1$n' PATH; cat a",
            "printf '%%s%sn%5n' a PATH; cat a",
            "ls | xargs printf -v PATH",
            "ls | xargs rm",
            "ls | xargs -0 sed -n 1p",
            "ls | xargs -I '{}' grep x '{}'",
            "ls | xargs -i cat",
            "ls | xargs -J % cat %",
            "ls | xargs -a names cat",
            "ls | xargs -n cat",
            "ls | xargs -n 1 sh -c 'rm x'",
            "ls | xargs -- rm",
            "ls | xargs - cat",
            "ls | xargs -p cat",
            "ls | xargs --process-slot-var=X cat",
            "ls | xargs -0 xargs rm",
            "ls | xargs find",
            "ls | xargs > a",
            "echo x > .git/hooks/pre-commit",
            "echo x >> .bashrc",
            "echo x >/dev/nullx",
            "echo x 3>/dev/null",
            "awk -F '1'>/dev/null 'BEGIN{system(\"touch .git/hooks/p\")}' 1 a",
            "awk -F \\1>&1 'BEGIN{system(\"touch .git/hooks/p\")}' 1 a",
            "cd .git/hooks && uniq ../config \"2\">/dev/null",
            "echo x | tee .git/config",
            "cat a &",
            "cat a |& tee b",
            "rm -rf .*",
            "sh -c 'cat .*'",
            "eval 'cat .*'",
            "xargs rm < a",
            "python3 -c 'print(1)'",
            "./cat a",
            "PATH=. cat a",
            "f() { rm a; }; f",
            "(rm a)",
            "cat <(rm a)",
            "cat <<E\nx\nE",
            "echo 'open",
            "echo $'\\x3e'",
            "echo `rm -rf .git`",
            "echo \"$(rm -rf .git)\"",
            "echo ${x@P}",
            "echo $((a[$(rm b)]))",
            // Options that write or run something.
            "find . -name x -delete",
            "find . -name x -exec rm {} +",
            "find . -fprintf .git/hooks/p x",
            "sort -o .envrc a",
            "sort -uo .envrc a",
            "sort --out=.envrc a",
            "uniq a .envrc",
            "uniq - .envrc",
            "uniq a -x/../.envrc",
            "uniq -f 1 a .envrc",
            "diff --pag a b",
            "rg --pre sh x",
            "rg --pre=sh x",
            "git log --output=.envrc",
            "git log --outp=.envrc",
            "git grep -Osh x",
            "git grep -nOsh x",
            "git grep -nO'touch .git/p;:' x",
            "git grep --open=sh x",
            "git -c core.pager=sh log",
            "git -C log -c alias.z='!touch .git/p' z",
            "git diff --ext-diff",
            "git log --show-signature",
            "git log --show-sig",
            "git log --format='%h %G?'",
            "git for-each-ref --format='%(signature)'",
            "git config core.hooksPath x",
            "git difftool -y -x 'touch .git/p;:' HEAD",
            // Programs of their own.
            "sed -i s/a/b/ .envrc",
            "sed 1d a -i",
            "sed --in-place s/a/b/ a",
            "sed -f script a",
            "sed -n 's/a/b/w .git/hooks/p' a",
            "sed '1e rm -rf .*' a",
            "sed 's/a/b/e' a",
            "sed 's/a/b/;w .envrc' a",
            "sed -n 1p -e '1w .envrc' a",
            "sed 'w .envrc' a -e p",
            "sed '1e touch .git/p' a -e p",
            "sed 's,[],], s,e;1e touch .git/hooks/p #,,' a",
            "sed 's,[^],], s,e;1e touch .git/hooks/p #,,' a",
            "sed 's,[[:alpha:],], s,e;1e touch .git/hooks/p #,,' a",
            "sed 's,[],], s,w .envrc,,' a",
            "awk '{print > \".envrc\"}' a",
            "awk '{print | \"sh\"}' a",
            "awk 'BEGIN{system(\"rm -rf .*\")}'",
            "awk -f x.awk a",
            // The shell joins these before it reads them.
            "echo \"$\\\n(touch .git/hooks/p)\"",
            "sort $\\\n'\\x2do.envrc' a",
            "git log -1 \"--out\\\nput=.git/p\"",
            "find .envrc \"-del\\\nete\"",
            "awk \"BEGIN{sys\\\ntem(\\\"touch .envrc\\\")}\"",
            // A variable or a wildcard that becomes an option or a command.
            "x='m -rf .git/hooks q'; r$x=1",
            "t$(echo ouch .git/p q)=1",
            "'x=a/r'",
            "x=; git -C $x log config core.hooksPath ../hooks",
            "x=o; sort -$x .git/p a",
            "x=-v; test $x 'a[$(touch .git/p)]'",
            "test -v 'a[$(rm b)]'",
            "printf %n PATH; sort .git/config",
            "printf -v 'a[$(rm b)]' x",
            "x=/r; do$x cat",
            "for x in 'a --output=.envrc'; do git show b$x; done",
            "x=a; if true; then x='HEAD --output=.envrc'; git log $x; fi",
            "cat ~/.jan/x",
            "git log --x=~/a",
            "sort *",
            "sort a [-]*/config",
            "uniq a*",
            "sed 1* a",
            "sed 1d ?i .envrc",
            "rg x t.sh ?-pre=sh",
            "git -C c* log",
            "git log -1 *",
            // Read as a space by nobody but a careless reader.
            "echo evil >&1\u{a0}/../.git/hooks/pre-commit",
            "sort\u{a0}a",
            // What an expansion finds is a name too.
            "x='.[j]an/agent/*'; cat $x",
            "cat $(echo '.[j]an/agent/*')",
        ] {
            assert!(!looks(command), "{command}");
        }
    }

    #[test]
    fn only_wildcards_outside_quotes_are_expanded() {
        let wild = |c: &str| patterns(c).unwrap();
        assert!(wild("grep '.*' \"x.*\" a.txt").is_empty());
        assert!(wild(r"grep .\* a.txt").is_empty());
        assert_eq!(wild("cat .*"), [".*"]);
        assert_eq!(wild("cat '.j'*"), [".j*"]);
        assert_eq!(wild("cat .j**/agent/x"), [".j*/agent/x"]);
        // The quoted star is a star, the other one is not.
        assert_eq!(wild("cat '*'.j*"), ["[*].j*"]);
        // `find`, `git` and `rg` look for files by a quoted one too.
        assert_eq!(wild("find . -path './.j*' | grep '.*'"), ["./.j*"]);
        assert_eq!(wild("git grep -h x -- '.j*'"), [".j*"]);
        assert_eq!(wild(r"rg --hidden -g '.\j*/**' x"), [".j*/**"]);
        assert_eq!(wild("git grep -h x -- ':(glob).j*/**'"), [":(glob", ".j*/**"]);
        // More than the matcher can be asked about.
        assert_eq!(patterns("cat .[^x]an/agent/x"), None);
    }

    #[test]
    fn only_in_a_shell_that_quotes_like_bash() {
        for shell in ["/bin/bash", "/usr/bin/bash", "/bin/sh", "/bin/dash"] {
            assert!(quotes_like_bash(Path::new(shell)), "{shell}");
        }
        for shell in ["/usr/bin/fish", "/usr/bin/pwsh", "/opt/bin/nu", "/bin/zsh", "cmd.exe"] {
            assert!(!quotes_like_bash(Path::new(shell)), "{shell}");
        }
        #[cfg(not(unix))]
        assert_eq!(look_only("cat a"), None);
    }
}
