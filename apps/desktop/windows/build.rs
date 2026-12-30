use std::{env, fs, path::PathBuf, process::Command};

#[cfg(target_arch = "aarch64")]
const CATALOG: &str = "../shared/launcher/rules/arm64/catalog.json";
#[cfg(not(target_arch = "aarch64"))]
const CATALOG: &str = "../shared/launcher/rules/catalog.json";
// Windows sizes of assets/brand/kit/01-Swift-vector/app-icon-dark.svg.
const ICON: &str = "src/native/Rovewire.ico";

// A normal Cargo invocation outside a Developer Command Prompt may not
// have rc.exe on PATH. The SDK compiler runs on the build host.
fn sdk_rc() -> Option<PathBuf> {
    let sdk = env::var_os("WindowsSdkDir")
        .map(PathBuf::from)
        .or_else(|| {
            Some(PathBuf::from(env::var_os("ProgramFiles(x86)")?).join("Windows Kits/10"))
        })?;
    let host = match env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => "x86",
    };
    fs::read_dir(sdk.join("bin"))
        .ok()?
        .flatten()
        .map(|entry| entry.path().join(host).join("rc.exe"))
        .filter(|path| path.is_file())
        .max()
}

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    for input in [
        CATALOG,
        ICON,
        "src/native/rovewire.rc",
        "src/native/launcher.manifest",
    ] {
        println!("cargo:rerun-if-changed={input}");
    }
    for name in ["RC", "WindowsSdkDir", "WINDRES"] {
        println!("cargo:rerun-if-env-changed={name}");
    }

    let catalog: serde_json::Value = serde_json::from_slice(&fs::read(CATALOG).unwrap()).unwrap();
    let version = catalog["catalog_version"]
        .as_str()
        .expect("catalog_version");
    let parts: Vec<_> = version.split('.').collect();
    assert!(
        parts.len() == 6
            && parts
                .iter()
                .all(|s| { (1..=6).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_digit()) }),
        "Expected a six-part desktop version in {CATALOG}"
    );
    // Windows' fixed fields only allow four WORDs. Preserve all six parts
    // in the FileVersion and ProductVersion strings shown by Explorer.
    // Cap only the numeric fields if a six-digit component exceeds a WORD.
    let base = parts[..3]
        .iter()
        .map(|s| s.parse::<u16>().unwrap_or(u16::MAX).to_string())
        .collect::<Vec<_>>()
        .join(",");
    let script = include_str!("src/native/rovewire.rc")
        .replace("@BASE@", &base)
        .replace("@VERSION@", version);
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::copy(ICON, out.join("Rovewire.ico")).unwrap();
    fs::copy(
        "src/native/launcher.manifest",
        out.join("launcher.manifest"),
    )
    .unwrap();
    fs::write(out.join("Rovewire.rc"), script).unwrap();
    let (mut command, object) = if env::var("CARGO_CFG_TARGET_ENV").unwrap() == "gnu" {
        let mut cmd = Command::new(env::var_os("WINDRES").unwrap_or_else(|| "windres".into()));
        cmd.args(["-O", "coff", "-i", "Rovewire.rc", "-o", "Rovewire.o"]);
        (cmd, "Rovewire.o")
    } else {
        println!("cargo:rustc-link-arg-bin=Rovewire=/MANIFEST:NO");
        let rc = env::var_os("RC")
            .map(PathBuf::from)
            .or_else(sdk_rc)
            .unwrap_or_else(|| "rc.exe".into());
        let mut cmd = Command::new(rc);
        cmd.args(["/nologo", "/fo", "Rovewire.res", "Rovewire.rc"]);
        (cmd, "Rovewire.res")
    };
    let status = command.current_dir(&out).status().unwrap_or_else(|error| {
        panic!("Cannot run {command:?} ({error}). Set RC (MSVC) or WINDRES (GNU).")
    });
    assert!(status.success(), "Resource compilation failed: {command:?}");
    println!(
        "cargo:rustc-link-arg-bin=Rovewire={}",
        out.join(object).display()
    );
}
