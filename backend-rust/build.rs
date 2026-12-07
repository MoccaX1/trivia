use std::{env, fs, process::Command};

fn output(program: &str, args: &[&str]) -> Option<String> {
    let result = Command::new(program).args(args).output().ok()?;
    result
        .status
        .success()
        .then(|| String::from_utf8_lossy(&result.stdout).trim().to_owned())
}

fn supplied(key: &str) -> Option<String> {
    println!("cargo:rerun-if-env-changed={key}");
    env::var(key).ok().filter(|value| !value.is_empty())
}

fn main() {
    println!("cargo:rerun-if-changed=src");
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=Cargo.toml");

    let build_id = supplied("TRIVIA_BUILD_ID").unwrap_or_else(|| {
        fs::read_to_string("/proc/sys/kernel/random/uuid")
            .expect("generate a build ID or set TRIVIA_BUILD_ID")
            .trim()
            .to_owned()
    });
    assert!(
        (1..=128).contains(&build_id.len())
            && build_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-')),
        "Invalid TRIVIA_BUILD_ID"
    );
    let built_at = output("date", &["-u", "+%Y-%m-%dT%H:%M:%SZ"]).expect("read UTC build time");
    println!("cargo:rustc-env=TRIVIA_ARTIFACT_ID={build_id}");
    println!("cargo:rustc-env=TRIVIA_ARTIFACT_TIME={built_at}");
    if let Some(sha) = supplied("TRIVIA_GIT_SHA")
        .or_else(|| output("git", &["rev-parse", "--short=12", "HEAD"]))
        .filter(|sha| {
            (7..=64).contains(&sha.len()) && sha.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
    {
        println!(
            "cargo:rustc-env=TRIVIA_ARTIFACT_SHA={}",
            &sha[..sha.len().min(12)]
        );
    }
    let dirty = match supplied("TRIVIA_GIT_DIRTY").as_deref() {
        Some("true") => Some(true),
        Some("false") => Some(false),
        Some(_) => panic!("Invalid TRIVIA_GIT_DIRTY"),
        None => output("git", &["status", "--porcelain"]).map(|status| !status.is_empty()),
    };
    if let Some(dirty) = dirty {
        println!("cargo:rustc-env=TRIVIA_ARTIFACT_DIRTY={dirty}");
    }
}
