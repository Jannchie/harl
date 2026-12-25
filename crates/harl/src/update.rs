//! 新版本检测与自更新：查 GitHub Releases 的最新版本，下载本平台的包，核对签名和 sha256，替换 harl / harlw，再重启。
//!
//! 发布包（见 .github/workflows/release.yml）：`harl-<target>.zip`（Windows）/ `harl-<target>.tar.gz`，
//! 里面是 harl 和 harlw；旁边有 `<包名>.sha256` 和 `<包名>.sig`（见 scripts/sign.mjs）。
//! sha256 和包在同一个 Release 里，只防下载出错；防有人换掉 Release 里的包靠签名：私钥不在 Release 里，公钥编在这里。
//!
//! 替换：新文件先写成 `<名>.new`；Windows 不能覆盖正在运行的 exe，但能改名，所以旧的先挪成 `<名>.old`（下次启动时删掉），
//! Unix 直接 rename 覆盖。重启：有守护者（HARL_SUPERVISED）就以 EXIT_RESTART 退出交给它；没有就自己拉起新进程再退出。

use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use rust_i18n::t;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::common::{EXIT_RESTART, RESTARTED_ENV, SUPERVISED_ENV};
use crate::term::warn;

pub const CURRENT: &str = env!("CARGO_PKG_VERSION");
const TARGET: &str = env!("HARL_TARGET");
/// 查到结果后这么久内不再查；查失败（离线）的话隔得短一些
const FRESH: Duration = Duration::from_secs(6 * 3600);
const RETRY: Duration = Duration::from_secs(15 * 60);
/// 自动更新：启动后先等这么久再查（不和启动时的 capture、预热抢），之后每 FRESH 查一次
const AUTO_FIRST: Duration = Duration::from_secs(60);
/// 发布签名的公钥，一行一把（十六进制），`#` 开头是注释。有公钥时没有签名的版本不装
const RELEASE_KEYS: &str = include_str!("../release-keys.txt");
const BINARIES: [&str; 2] = ["harl", "harlw"];

/// `https://github.com/<owner>/<repo>` → `<owner>/<repo>`
fn repo() -> &'static str {
    env!("CARGO_PKG_REPOSITORY").trim_end_matches('/').trim_start_matches("https://github.com/")
}

fn asset_name() -> String {
    format!("harl-{TARGET}.{}", if cfg!(windows) { "zip" } else { "tar.gz" })
}

#[derive(Deserialize, Clone)]
struct GhRelease {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    body: Option<String>,
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

#[derive(Deserialize, Clone)]
struct GhAsset {
    name: String,
    browser_download_url: String,
}

#[derive(Serialize, Clone)]
pub struct Latest {
    pub version: String,
    pub url: String,
    pub notes: String,
    pub published_at: Option<String>,
}

#[derive(Serialize)]
pub struct VersionInfo {
    pub current: &'static str,
    pub latest: Option<Latest>,
    pub update_available: bool,
    /// 这个进程能不能自己更新；不能时 reason 说明为什么
    pub can_update: bool,
    pub reason: Option<String>,
    /// 这个进程的自更新走到哪了
    pub phase: PhaseName,
    /// 这次查 GitHub 失败了（离线等）。latest 可能是之前查到的；`harl update` 用它区分"查不了"和"没有发布"
    #[serde(skip)]
    pub check_failed: bool,
}

/// [`Phase`] 对外的样子：`"idle"` | `"installing"` | `"installed"`
#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum PhaseName {
    Idle,
    Installing,
    Installed,
}

/// `v1.2.3` / `1.2.3-rc.1` → [1, 2, 3]；比较只看数字部分
fn numeric(v: &str) -> Option<Vec<u64>> {
    let core = v.trim_start_matches('v').split(['-', '+']).next()?;
    core.split('.').map(|p| p.parse().ok()).collect()
}

pub fn is_newer(candidate: &str, current: &str) -> bool {
    matches!((numeric(candidate), numeric(current)), (Some(a), Some(b)) if a > b)
}

fn client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .user_agent(concat!("harl/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(120))
        .build()?)
}

/// 最新的正式版；仓库还没有发布过（404）就是 None
async fn fetch_latest() -> Result<Option<GhRelease>> {
    let url = format!("https://api.github.com/repos/{}/releases/latest", repo());
    let resp = client()?.get(&url).header("accept", "application/vnd.github+json").send().await?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    let resp = resp.error_for_status().context(t!("update.query_releases"))?;
    Ok(Some(serde_json::from_slice(&resp.bytes().await?)?))
}

async fn download(url: &str) -> Result<Vec<u8>> {
    let resp = client()?.get(url).send().await?.error_for_status().with_context(|| t!("update.download", url = url))?;
    Ok(resp.bytes().await?.to_vec())
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    let s = s.trim();
    if !s.len().is_multiple_of(2) || !s.is_ascii() {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok()).collect()
}

fn release_keys(text: &str) -> Vec<&str> {
    text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')).collect()
}

/// 签名是不是 `keys` 里某一把签的。签的内容带版本和包名：拿旧版本的包、别的平台的包来冒充也核对不过
fn signed_by(keys: &[&str], version: &str, name: &str, sha256: &str, sig: &str) -> bool {
    use aws_lc_rs::signature::{ED25519, UnparsedPublicKey};
    let text = format!("harl {version} {name} {sha256}\n");
    let Some(sig) = unhex(sig) else { return false };
    keys.iter()
        .filter_map(|k| unhex(k))
        .any(|k| UnparsedPublicKey::new(&ED25519, k).verify(text.as_bytes(), &sig).is_ok())
}

/// 包里的 harl / harlw，按文件名找（不管包里有没有一层目录）
fn extract(archive: &[u8]) -> Result<Vec<(&'static str, Vec<u8>)>> {
    let want = |path: &str| {
        let file = path.rsplit(['/', '\\']).next().unwrap_or(path);
        BINARIES.into_iter().find(|b| file == format!("{b}{}", std::env::consts::EXE_SUFFIX))
    };
    let mut out = Vec::new();
    if cfg!(windows) {
        let mut zip = zip::ZipArchive::new(Cursor::new(archive))?;
        for i in 0..zip.len() {
            let mut f = zip.by_index(i)?;
            if let Some(name) = want(f.name()) {
                let mut buf = Vec::new();
                f.read_to_end(&mut buf)?;
                out.push((name, buf));
            }
        }
    } else {
        let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(archive));
        for entry in tar.entries()? {
            let mut entry = entry?;
            let path = entry.path()?.to_string_lossy().into_owned();
            if let Some(name) = want(&path) {
                let mut buf = Vec::new();
                entry.read_to_end(&mut buf)?;
                out.push((name, buf));
            }
        }
    }
    if !out.iter().any(|(n, _)| *n == "harl") {
        bail!(t!("update.no_binary"));
    }
    Ok(out)
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// 新二进制放到 dir 下，替换同名的旧文件
fn replace(dir: &Path, files: &[(&str, Vec<u8>)]) -> Result<()> {
    for (name, bytes) in files {
        let target = dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
        let new = with_suffix(&target, ".new");
        std::fs::write(&new, bytes).with_context(|| t!("update.write", path = new.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&new, std::fs::Permissions::from_mode(0o755))?;
        }
        if cfg!(windows) && target.exists() {
            // 上次留下的 .old 可能还被占着：harlw 要到下次登录才重启，一直从 harlw.exe.old 跑。
            // 删不掉就换个带时间的名字，不然从第二次更新起就挪不开了
            let mut old = with_suffix(&target, ".old");
            if std::fs::remove_file(&old).is_err() && old.exists() {
                let ms = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
                old = with_suffix(&target, &format!(".old-{ms}"));
            }
            std::fs::rename(&target, &old).with_context(|| t!("update.move_aside", path = target.display()))?;
        }
        std::fs::rename(&new, &target).with_context(|| t!("update.swap_in", path = target.display()))?;
    }
    Ok(())
}

/// 删掉之前更新留下的 `.old` / `.old-<时间>`（Windows 上那时还在运行，删不掉；还在运行的这次也删不掉，下次再说）
pub fn cleanup() {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let Some(dir) = exe.parent() else { return };
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let prefixes: Vec<String> = BINARIES.iter().map(|b| format!("{b}{}.old", std::env::consts::EXE_SUFFIX)).collect();
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name.to_str().is_some_and(|n| prefixes.iter().any(|p| n.starts_with(p.as_str()))) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// 下载、校验、替换。返回装上的版本
async fn install(rel: &GhRelease, dir: &Path) -> Result<String> {
    let name = asset_name();
    let find = |n: &str| rel.assets.iter().find(|a| a.name == n).map(|a| a.browser_download_url.clone());
    let url = find(&name).with_context(|| t!("update.no_asset", tag = rel.tag_name, name = name))?;
    let sum_url =
        find(&format!("{name}.sha256")).with_context(|| t!("update.no_checksum", tag = rel.tag_name, name = name))?;
    let version = rel.tag_name.trim_start_matches('v');
    let keys = release_keys(RELEASE_KEYS);
    let sig = match keys.is_empty() {
        true => None,
        // 没有签名就不用下载包了
        false => {
            let url = find(&format!("{name}.sig"))
                .with_context(|| t!("update.no_signature", tag = rel.tag_name, name = name))?;
            Some(String::from_utf8(download(&url).await?)?)
        }
    };
    let archive = download(&url).await?;
    let want = String::from_utf8(download(&sum_url).await?)?;
    let want = want.split_whitespace().next().unwrap_or_default().to_ascii_lowercase();
    let got = sha256_hex(&archive);
    if got != want {
        bail!(t!("update.checksum_mismatch", name = name, got = got, want = want));
    }
    if sig.is_some_and(|sig| !signed_by(&keys, version, &name, &got, &sig)) {
        bail!(t!("update.bad_signature", name = name));
    }
    let files = extract(&archive)?;
    let dir = dir.to_path_buf();
    tokio::task::spawn_blocking(move || replace(&dir, &files)).await??;
    Ok(version.to_string())
}

/// 拿着这把锁重启：serve 传的是存储的写锁，保证不会在 capture 写到一半时退出。手动和自动更新都走这里
pub fn restart_holding<T>(lock: &std::sync::Mutex<T>, exe: &Path) -> ! {
    let _quiet = lock.lock().unwrap_or_else(|p| p.into_inner());
    restart(exe)
}

/// 用新二进制重启自己。不返回
pub fn restart(exe: &Path) -> ! {
    if std::env::var_os(SUPERVISED_ENV).is_some() {
        std::process::exit(EXIT_RESTART);
    }
    // 新进程会等端口空出来（见 serve 的 bind 重试）
    match std::process::Command::new(exe).args(std::env::args_os().skip(1)).env(RESTARTED_ENV, "1").spawn() {
        Ok(_) => std::process::exit(0),
        Err(e) => {
            eprintln!("error: {}", t!("update.restart_failed", error = e));
            std::process::exit(1)
        }
    }
}

/// 一个进程里的自更新走到哪了。只进不退，除了装失败回到 Idle 可以重试：
/// Idle → Installing → Installed（新二进制已换上，等调用方重启；之后再要更新直接给装好的版本，不重装）
enum Phase {
    Idle,
    Installing,
    Installed(String),
}

impl Phase {
    fn name(&self) -> PhaseName {
        match self {
            Phase::Idle => PhaseName::Idle,
            Phase::Installing => PhaseName::Installing,
            Phase::Installed(_) => PhaseName::Installed,
        }
    }
}

/// 拿着它期间 phase 是 Installing。没 complete 就被丢掉（装失败、panic、future 被取消）时退回 Idle，
/// 所以 phase 不会卡在 Installing
struct Installing<'a> {
    up: &'a Updater,
    done: bool,
}

impl Installing<'_> {
    fn complete(mut self, version: String) {
        *self.up.phase() = Phase::Installed(version);
        self.done = true;
    }
}

impl Drop for Installing<'_> {
    fn drop(&mut self) {
        if !self.done {
            *self.up.phase() = Phase::Idle;
        }
    }
}

/// 查一次 GitHub 的结果
#[derive(Clone)]
enum Check {
    Found(GhRelease),
    /// 仓库还没有发布过
    NoRelease,
    /// 没查成（离线等），带着错误
    Failed(String),
}

struct Cached {
    at: Instant,
    ttl: Duration,
    check: Check,
}

/// serve 持有一个：缓存最新版本，防止并发更新
pub struct Updater {
    check: bool,
    /// 启动时的可执行文件路径：更新后 Windows 上 current_exe 可能指向改了名的旧文件
    exe: PathBuf,
    cache: tokio::sync::Mutex<Option<Cached>>,
    phase: std::sync::Mutex<Phase>,
}

impl Updater {
    pub fn new(check: bool) -> Self {
        Self {
            check,
            exe: std::env::current_exe().unwrap_or_default(),
            cache: Default::default(),
            phase: std::sync::Mutex::new(Phase::Idle),
        }
    }

    pub fn exe(&self) -> &Path {
        &self.exe
    }

    /// 查失败时不丢掉之前查到的版本（页面上的提示不会因为一次断网就消失），只是早点重查
    async fn latest(&self, force: bool) -> Check {
        let mut cache = self.cache.lock().await;
        if let Some(c) = &*cache
            && !force
            && c.at.elapsed() < c.ttl
        {
            return c.check.clone();
        }
        let (check, ttl) = match fetch_latest().await {
            Ok(Some(r)) => (Check::Found(r), FRESH),
            Ok(None) => (Check::NoRelease, RETRY),
            Err(e) => {
                let error = format!("{e:#}");
                warn(t!("update.check_failed", error = error));
                match cache.as_ref().map(|c| &c.check) {
                    Some(found @ Check::Found(_)) => (found.clone(), RETRY),
                    _ => (Check::Failed(error), RETRY),
                }
            }
        };
        *cache = Some(Cached { at: Instant::now(), ttl, check: check.clone() });
        check
    }

    fn blocker(&self) -> Option<String> {
        if cfg!(debug_assertions) {
            Some(t!("update.dev_build").into_owned())
        } else if self.exe.parent().is_none_or(|d| std::fs::metadata(d).is_ok_and(|m| m.permissions().readonly())) {
            Some(t!("update.not_writable", path = self.exe.display()).into_owned())
        } else {
            None
        }
    }

    pub async fn info(&self, force: bool) -> VersionInfo {
        let check = if self.check || force { self.latest(force).await } else { Check::NoRelease };
        let rel = match &check {
            Check::Found(r) => Some(r),
            _ => None,
        };
        let latest = rel.map(|r| Latest {
            version: r.tag_name.trim_start_matches('v').to_string(),
            url: r.html_url.clone(),
            notes: r.body.clone().unwrap_or_default(),
            published_at: r.published_at.clone(),
        });
        let update_available = latest.as_ref().is_some_and(|l| is_newer(&l.version, CURRENT));
        let reason = self.blocker().or_else(|| {
            rel.filter(|r| !r.assets.iter().any(|a| a.name == asset_name()))
                .map(|_| t!("update.no_target_asset", target = TARGET).into_owned())
        });
        VersionInfo {
            current: CURRENT,
            latest,
            update_available,
            can_update: reason.is_none(),
            reason,
            phase: self.phase().name(),
            check_failed: matches!(check, Check::Failed(_)),
        }
    }

    /// 这个进程能不能自己更新（开发构建、目录不可写时不能）
    pub fn can_self_update(&self) -> bool {
        self.blocker().is_none()
    }

    /// 锁只在迁移那一下拿，不跨 await
    fn phase(&self) -> std::sync::MutexGuard<'_, Phase> {
        self.phase.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 装最新版，返回装上的版本；调用方随后 `restart`。force：不用缓存，马上去 GitHub 查。
    /// 已经装好、还没重启时（比如手动点更新和自动更新撞上）直接返回那个版本
    pub async fn update(&self, force: bool) -> Result<String> {
        if let Some(r) = self.blocker() {
            bail!(r);
        }
        let guard = {
            let mut p = self.phase();
            match &*p {
                Phase::Idle => *p = Phase::Installing,
                Phase::Installing => bail!(t!("update.busy")),
                Phase::Installed(v) => return Ok(v.clone()),
            }
            Installing { up: self, done: false }
        };
        let rel = match self.latest(force).await {
            Check::Found(r) => r,
            Check::NoRelease => bail!(t!("update.no_release_found")),
            Check::Failed(e) => bail!(t!("update.check_failed", error = e)),
        };
        let v = rel.tag_name.trim_start_matches('v');
        if !is_newer(v, CURRENT) {
            bail!(t!("update.up_to_date", version = CURRENT));
        }
        let version = install(&rel, self.exe.parent().context(t!("update.no_exe_dir"))?).await?;
        guard.complete(version.clone());
        Ok(version)
    }
}

/// 后台自动更新的循环：查到能装的新版本就装上，返回装上的版本，调用方随后重启。
/// 装不了（开发构建、目录不可写）时调用方应先用 [`Updater::can_self_update`] 判断，不要启动它
pub async fn auto(up: &Updater) -> String {
    tokio::time::sleep(AUTO_FIRST).await;
    loop {
        let info = up.info(true).await;
        if info.update_available && info.can_update {
            // 刚查过，用缓存，不再请求一次 GitHub
            match up.update(false).await {
                Ok(v) => return v,
                Err(e) => warn(t!("update.auto_failed", error = e : {:#})),
            }
        }
        tokio::time::sleep(FRESH).await;
    }
}

/// `harl update`
/// `data_dir` 只用来看后台服务是不是还在跑旧版本；解析不出来（None）就不提示
pub fn cli(check_only: bool, data_dir: Option<&Path>) -> Result<()> {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let up = Updater::new(true);
    let info = rt.block_on(up.info(true));
    let Some(latest) = &info.latest else {
        // 查不了（上面已经警告过原因）不等于没有发布
        if info.check_failed {
            bail!(t!("update.check_unavailable", version = CURRENT));
        }
        println!("{}", t!("update.no_releases", version = CURRENT, repo = repo()));
        return Ok(());
    };
    if !info.update_available {
        println!("{}", t!("update.up_to_date", version = CURRENT));
        return Ok(());
    }
    println!("{}", t!("update.available", current = CURRENT, latest = latest.version, url = latest.url));
    if check_only {
        return Ok(());
    }
    // 上面 info(true) 刚查过，用缓存
    let v = rt.block_on(up.update(false))?;
    println!("{}", t!("update.updated", version = v));
    if data_dir.is_some_and(crate::service::is_running) {
        println!("{}", t!("update.service_stale"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_compare() {
        assert!(is_newer("0.2.0", "0.1.9"));
        assert!(is_newer("v1.0.0", "0.9.9"));
        assert!(is_newer("0.10.0", "0.9.0"));
        assert!(!is_newer("0.1.0", "0.1.0"));
        assert!(!is_newer("0.1.0-rc.1", "0.1.0"));
        assert!(!is_newer("garbage", "0.1.0"));
    }

    /// 造一个和 release.yml 打出来一样形状的包：解出 harl / harlw，替换掉目录里的旧文件
    #[test]
    fn extract_and_replace() {
        use std::io::Write;
        let exe = |b: &str| format!("{b}{}", std::env::consts::EXE_SUFFIX);
        let archive = if cfg!(windows) {
            let mut buf = Cursor::new(Vec::new());
            let mut zip = zip::ZipWriter::new(&mut buf);
            for (name, body) in
                [(exe("harl"), b"new-harl".as_slice()), (exe("harlw"), b"new-harlw"), ("README.md".into(), b"x")]
            {
                zip.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
                zip.write_all(body).unwrap();
            }
            zip.finish().unwrap();
            buf.into_inner()
        } else {
            let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
            for (name, body) in [(exe("harl"), b"new-harl".as_slice()), (exe("harlw"), b"new-harlw")] {
                let mut h = tar::Header::new_gnu();
                h.set_size(body.len() as u64);
                h.set_mode(0o755);
                h.set_cksum();
                tar.append_data(&mut h, format!("harl-x/{name}"), body).unwrap();
            }
            tar.into_inner().unwrap().finish().unwrap()
        };
        let files = extract(&archive).unwrap();
        assert_eq!(files.len(), 2);

        let dir = std::env::temp_dir().join(format!("harl-update-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(exe("harl")), b"old").unwrap();
        replace(&dir, &files).unwrap();
        assert_eq!(std::fs::read(dir.join(exe("harl"))).unwrap(), b"new-harl");
        assert_eq!(std::fs::read(dir.join(exe("harlw"))).unwrap(), b"new-harlw");
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 装到一半被丢掉（出错、future 被取消）回到 Idle；complete 了才是 Installed
    #[test]
    fn installing_guard() {
        let up = Updater::new(false);
        *up.phase() = Phase::Installing;
        drop(Installing { up: &up, done: false });
        assert_eq!(up.phase().name(), PhaseName::Idle);
        *up.phase() = Phase::Installing;
        Installing { up: &up, done: false }.complete("9.9.9".into());
        assert!(matches!(&*up.phase(), Phase::Installed(v) if v == "9.9.9"));
        assert_eq!(serde_json::to_string(&PhaseName::Installing).unwrap(), "\"installing\"");
    }

    // 夹具是 scripts/sign.mjs 的写法签出来的：两边对签名内容的理解要一致
    #[test]
    fn only_the_signed_version_and_package_pass() {
        let key = "736e2657fa1a20ea7d6093d1b356538de4f8c0260a46ae9506f7ad32e9efdeea";
        let sig = "8c0380fc1bf52da3f440543ac58c878c94e18b6f54aa12e2f96a5ce9d055d70afa37890b64357ca3c5e3f319b98b7188b465602d28ddae0c4568a73187f1900f\n";
        let sha = sha256_hex(b"abc");
        let other = "00".repeat(32);
        assert!(signed_by(&[&other, key], "1.2.3", "harl-x.zip", &sha, sig));
        assert!(!signed_by(&[key], "1.2.4", "harl-x.zip", &sha, sig), "旧版本冒充新版本");
        assert!(!signed_by(&[key], "1.2.3", "harl-y.zip", &sha, sig), "别的平台的包");
        assert!(!signed_by(&[key], "1.2.3", "harl-x.zip", &sha256_hex(b"abd"), sig), "包被换过");
        assert!(!signed_by(&[&other], "1.2.3", "harl-x.zip", &sha, sig), "别人的密钥");
        for bad in ["", "zz", "abc", "签名"] {
            assert!(!signed_by(&[key], "1.2.3", "harl-x.zip", &sha, bad));
        }
    }

    #[test]
    fn embedded_keys_are_well_formed() {
        assert_eq!(release_keys("# x\n\n ab \r\ncd\n"), ["ab", "cd"]);
        for k in release_keys(RELEASE_KEYS) {
            assert_eq!(unhex(k).map(|b| b.len()), Some(32), "{k}");
        }
    }

    #[test]
    fn repo_from_manifest() {
        assert_eq!(repo(), "Jannchie/harl");
    }
}
