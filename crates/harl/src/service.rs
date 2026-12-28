//! `harl service`：登录后自动在后台跑 `harl serve`（或 `harl agent`），挂了自动拉起。都是用户级的，不需要管理员。
//!
//! - Windows：HKCU 的 Run 注册表项启动 `harlw.exe <参数>`；harlw 无窗口地拉起 harl 并看着它
//! - macOS：~/Library/LaunchAgents 下的 launchd agent（KeepAlive）
//! - Linux：systemd 用户服务（Restart=always）
//!
//! 三种守护都给 harl 设 HARL_SUPERVISED，更新完 harl 只需退出，由守护者用新二进制重启。

use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use rust_i18n::t;

use crate::common;

/// 交给守护者的 harl 参数，比如 `["serve"]`、`["agent", "--data-dir", "D:/harl"]`
pub struct Spec {
    pub args: Vec<String>,
    pub data_dir: PathBuf,
}

/// 命令行里一个参数的引号（Windows 注册表 / systemd 都按空格分参数）
fn quote(s: &str) -> String {
    if s.is_empty() || s.contains([' ', '\t', '"']) { format!("\"{}\"", s.replace('"', "\\\"")) } else { s.to_string() }
}

fn run(cmd: &mut Command) -> Result<String> {
    let out = cmd.output().with_context(|| t!("service.run", cmd = cmd : {:?}))?;
    if !out.status.success() {
        bail!(
            t!("service.run_failed", cmd = cmd : {:?}, stderr = String::from_utf8_lossy(&out.stderr).trim())
                .into_owned()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

pub fn install(spec: &Spec) -> Result<()> {
    imp::install(spec)?;
    println!("{}", t!("service.installed_runs", args = spec.args.join(" ")));
    println!("{}", t!("service.log", path = log_hint(&spec.data_dir)));
    Ok(())
}

pub fn uninstall(data_dir: &Path) -> Result<()> {
    imp::uninstall(data_dir)?;
    println!("{}", t!("service.uninstalled"));
    Ok(())
}

pub fn start(data_dir: &Path) -> Result<()> {
    imp::start(data_dir)
}

pub fn stop(data_dir: &Path) -> Result<()> {
    imp::stop(data_dir)
}

/// 停下再起来；没在跑就直接起。没安装是错误
pub fn restart(data_dir: &Path) -> Result<()> {
    if imp::installed(data_dir)?.is_none() {
        bail!(t!("service.install_first"));
    }
    imp::restart(data_dir)
}

pub fn status(data_dir: &Path) -> Result<()> {
    match imp::installed(data_dir)? {
        Some(cmd) => println!("{}", t!("service.installed", cmd = cmd)),
        None => println!("{}", t!("service.not_installed")),
    }
    println!(
        "{}",
        t!("service.running", state = if imp::running(data_dir)? { t!("service.yes") } else { t!("service.no") })
    );
    println!("{}", t!("service.log", path = log_hint(data_dir)));
    Ok(())
}

pub fn is_running(data_dir: &Path) -> bool {
    imp::running(data_dir).unwrap_or(false)
}

fn log_hint(data_dir: &Path) -> String {
    if cfg!(target_os = "linux") {
        "journalctl --user -u harl -f".into()
    } else {
        common::log_path(data_dir).display().to_string()
    }
}

#[cfg(windows)]
mod imp {
    use rust_i18n::t;
    use std::fs::OpenOptions;

    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        CREATE_NEW_PROCESS_GROUP, CreateProcessW, DETACHED_PROCESS, PROCESS_INFORMATION, STARTUPINFOW,
    };

    use super::*;

    const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    const VALUE: &str = "harl";

    pub fn install(spec: &Spec) -> Result<()> {
        let harlw = common::sibling("harlw")?;
        if !harlw.is_file() {
            bail!(t!("service.harlw_missing", path = harlw.display()));
        }
        let line = std::iter::once(quote(&harlw.to_string_lossy()))
            .chain(spec.args.iter().map(|a| quote(a)))
            .collect::<Vec<_>>()
            .join(" ");
        run(Command::new("reg").args(["add", RUN_KEY, "/v", VALUE, "/t", "REG_SZ", "/d", &line, "/f"]))?;
        // 换了参数要重启才生效
        stop(&spec.data_dir)?;
        launch(&line)
    }

    pub fn uninstall(data_dir: &Path) -> Result<()> {
        stop(data_dir)?;
        if installed(data_dir)?.is_some() {
            run(Command::new("reg").args(["delete", RUN_KEY, "/v", VALUE, "/f"]))?;
        }
        Ok(())
    }

    /// 注册表里记的那条命令
    pub fn installed(_: &Path) -> Result<Option<String>> {
        let Ok(out) = run(Command::new("reg").args(["query", RUN_KEY, "/v", VALUE])) else {
            return Ok(None);
        };
        Ok(out.lines().find_map(|l| l.split_once("REG_SZ").map(|(_, v)| v.trim().to_string())))
    }

    pub fn start(data_dir: &Path) -> Result<()> {
        let Some(line) = installed(data_dir)? else { bail!(t!("service.install_first")) };
        if running(data_dir)? {
            println!("{}", t!("service.already_running"));
            return Ok(());
        }
        // 直接把注册表里那条命令跑一遍
        launch(&line)?;
        println!("{}", t!("service.started"));
        Ok(())
    }

    /// stop 会等 harlw 真的退出，之后再按注册表里的命令起来
    pub fn restart(data_dir: &Path) -> Result<()> {
        stop(data_dir)?;
        start(data_dir)
    }

    pub fn stop(data_dir: &Path) -> Result<()> {
        if !running(data_dir)? {
            return Ok(());
        }
        let pid = std::fs::read_to_string(common::supervisor_pid_path(data_dir))?;
        // harlw 连同它拉起的 harl 一起结束
        run(Command::new("taskkill").args(["/T", "/F", "/PID", pid.trim()]))?;
        for _ in 0..50 {
            if !running(data_dir)? {
                println!("{}", t!("service.stopped"));
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        bail!(t!("service.harlw_not_exited"))
    }

    /// harlw 运行期间一直锁着 harlw.lock，拿不到锁就是在跑
    pub fn running(data_dir: &Path) -> Result<bool> {
        let Ok(f) = OpenOptions::new().write(true).open(common::supervisor_lock_path(data_dir)) else {
            return Ok(false);
        };
        Ok(f.try_lock().is_err())
    }

    /// 按命令行起一个独立的后台进程，不继承任何句柄。
    /// 不用 `std::process::Command`：它总让子进程继承所有可继承的句柄，标准输出设成 null 也一样；
    /// 后台进程会一直占着调用者的输出管道，`harl service restart | tail` 就永远等不到结尾
    pub fn launch(line: &str) -> Result<()> {
        // CreateProcessW 会改写命令行缓冲区，要可写
        let mut wide: Vec<u16> = line.encode_utf16().chain([0]).collect();
        let startup = STARTUPINFOW { cb: size_of::<STARTUPINFOW>() as u32, ..Default::default() };
        let mut process = PROCESS_INFORMATION::default();
        // SAFETY: 指针都指向活到调用结束的局部变量，命令行以 0 结尾；返回的两个句柄只在这里关一次
        unsafe {
            let ok = CreateProcessW(
                std::ptr::null(),
                wide.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0, // bInheritHandles
                DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP,
                std::ptr::null(),
                std::ptr::null(),
                &startup,
                &mut process,
            );
            if ok == 0 {
                return Err(std::io::Error::last_os_error()).with_context(|| t!("service.run", cmd = line));
            }
            CloseHandle(process.hThread);
            CloseHandle(process.hProcess);
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use rust_i18n::t;

    use super::*;
    use crate::common::SUPERVISED_ENV;

    const LABEL: &str = "com.jannchie.harl";

    fn plist() -> Result<PathBuf> {
        Ok(dirs::home_dir().context(t!("main.no_home"))?.join("Library/LaunchAgents").join(format!("{LABEL}.plist")))
    }

    fn domain() -> Result<String> {
        Ok(format!("gui/{}", run(Command::new("id").arg("-u"))?.trim()))
    }

    fn xml(s: &str) -> String {
        s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
    }

    pub fn install(spec: &Spec) -> Result<()> {
        let exe = std::env::current_exe()?;
        let log = common::log_path(&spec.data_dir);
        std::fs::create_dir_all(log.parent().unwrap())?;
        let args: String = std::iter::once(exe.to_string_lossy().into_owned())
            .chain(spec.args.iter().cloned())
            .map(|a| format!("    <string>{}</string>\n", xml(&a)))
            .collect();
        let body = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LABEL}</string>
  <key>ProgramArguments</key>
  <array>
{args}  </array>
  <key>EnvironmentVariables</key><dict><key>{SUPERVISED_ENV}</key><string>1</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict>
</plist>
"#,
            log = xml(&log.to_string_lossy())
        );
        let path = plist()?;
        std::fs::create_dir_all(path.parent().unwrap())?;
        let _ = stop(&spec.data_dir);
        std::fs::write(&path, body)?;
        run(Command::new("launchctl").args(["bootstrap", &domain()?, &path.to_string_lossy()]))?;
        Ok(())
    }

    pub fn uninstall(data_dir: &Path) -> Result<()> {
        let _ = stop(data_dir);
        let path = plist()?;
        if path.exists() {
            std::fs::remove_file(path)?;
        }
        Ok(())
    }

    pub fn installed(_: &Path) -> Result<Option<String>> {
        let path = plist()?;
        Ok(path.exists().then(|| path.display().to_string()))
    }

    pub fn start(_: &Path) -> Result<()> {
        run(Command::new("launchctl").args(["bootstrap", &domain()?, &plist()?.to_string_lossy()]))?;
        Ok(())
    }

    pub fn stop(_: &Path) -> Result<()> {
        run(Command::new("launchctl").args(["bootout", &format!("{}/{LABEL}", domain()?)]))?;
        Ok(())
    }

    /// 已载入就 kickstart -k（结束正在跑的再起），不用先 bootout 再 bootstrap：bootout 是异步的，紧接着 bootstrap 会失败
    pub fn restart(data_dir: &Path) -> Result<()> {
        if !running(data_dir)? {
            return start(data_dir);
        }
        run(Command::new("launchctl").args(["kickstart", "-k", &format!("{}/{LABEL}", domain()?)]))?;
        println!("{}", t!("service.restarted"));
        Ok(())
    }

    pub fn running(_: &Path) -> Result<bool> {
        Ok(Command::new("launchctl").args(["print", &format!("{}/{LABEL}", domain()?)]).output()?.status.success())
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod imp {
    use rust_i18n::t;

    use super::*;
    use crate::common::SUPERVISED_ENV;

    fn unit() -> Result<PathBuf> {
        Ok(dirs::config_dir().context(t!("service.no_config_dir"))?.join("systemd/user/harl.service"))
    }

    fn systemctl(args: &[&str]) -> Result<String> {
        run(Command::new("systemctl").arg("--user").args(args))
    }

    pub fn install(spec: &Spec) -> Result<()> {
        let exe = std::env::current_exe()?;
        let line = std::iter::once(quote(&exe.to_string_lossy()))
            .chain(spec.args.iter().map(|a| quote(a)))
            .collect::<Vec<_>>()
            .join(" ");
        let body = format!(
            "[Unit]\nDescription=harl: archive coding-agent sessions\nAfter=network-online.target\n\n\
             [Service]\nExecStart={line}\nEnvironment={SUPERVISED_ENV}=1\nRestart=always\nRestartSec=3\n\n\
             [Install]\nWantedBy=default.target\n"
        );
        let path = unit()?;
        std::fs::create_dir_all(path.parent().unwrap())?;
        std::fs::write(&path, body)?;
        systemctl(&["daemon-reload"])?;
        systemctl(&["enable", "harl"])?;
        systemctl(&["restart", "harl"])?;
        // 没有图形登录的服务器上，用户服务默认只在登录期间跑
        let user = std::env::var("USER").unwrap_or_default();
        let lingering = Command::new("loginctl")
            .args(["show-user", &user, "--property=Linger"])
            .output()
            .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains("yes"));
        if !lingering {
            println!("{}", t!("service.linger_hint", user = user));
        }
        Ok(())
    }

    pub fn uninstall(_: &Path) -> Result<()> {
        let path = unit()?;
        if path.exists() {
            let _ = systemctl(&["disable", "--now", "harl"]);
            std::fs::remove_file(path)?;
            systemctl(&["daemon-reload"])?;
        }
        Ok(())
    }

    pub fn installed(_: &Path) -> Result<Option<String>> {
        let path = unit()?;
        Ok(path.exists().then(|| path.display().to_string()))
    }

    pub fn start(_: &Path) -> Result<()> {
        systemctl(&["start", "harl"]).map(drop)
    }

    pub fn stop(_: &Path) -> Result<()> {
        systemctl(&["stop", "harl"]).map(drop)
    }

    /// 没在跑时 systemctl restart 也会起来
    pub fn restart(_: &Path) -> Result<()> {
        systemctl(&["restart", "harl"])?;
        println!("{}", t!("service.restarted"));
        Ok(())
    }

    pub fn running(_: &Path) -> Result<bool> {
        Ok(Command::new("systemctl").args(["--user", "is-active", "--quiet", "harl"]).status()?.success())
    }
}

#[cfg(test)]
mod tests {
    /// 后台进程还活着时，调用者的输出管道也要能读到结尾
    #[cfg(windows)]
    #[test]
    fn launched_process_does_not_hold_the_callers_pipe() {
        use std::io::Read;
        use std::os::windows::io::AsRawHandle;
        use std::time::{Duration, Instant};

        use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation};

        let (mut reader, writer) = std::io::pipe().unwrap();
        // SAFETY: writer 还没关，句柄有效
        let ok = unsafe { SetHandleInformation(writer.as_raw_handle(), HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) };
        assert_ne!(ok, 0);
        let started = Instant::now();
        // 大约活 9 秒
        super::imp::launch("ping -n 10 127.0.0.1").unwrap();
        drop(writer);
        reader.read_to_end(&mut Vec::new()).unwrap();
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
    }
}
