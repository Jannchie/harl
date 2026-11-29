//! 终端输出的约定：警告的写法、字节数的写法。各模块都用这里的，不要各写各的。

/// 非致命的问题统一这样打到 stderr：前缀固定英文，正文按当前语言
pub fn warn(msg: impl std::fmt::Display) {
    eprintln!("warning: {msg}");
}

/// 计数（tokens 之类）的写法：千进位，一位小数。精确值要看 JSON 输出
pub fn human_count(n: u64) -> String {
    const UNITS: [&str; 5] = ["", "K", "M", "B", "T"];
    let mut v = n as f64;
    let mut i = 0;
    while v >= 1000.0 && i < UNITS.len() - 1 {
        v /= 1000.0;
        i += 1;
    }
    if i == 0 { n.to_string() } else { format!("{v:.1}{}", UNITS[i]) }
}

pub fn human_bytes(n: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KiB", "MiB", "GiB", "TiB"];
    let mut v = n as f64;
    let mut i = 0;
    while v >= 1024.0 && i < UNITS.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 { format!("{n} B") } else { format!("{v:.1} {}", UNITS[i]) }
}
