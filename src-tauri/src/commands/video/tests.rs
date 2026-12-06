use super::output::publish_video_output;
use super::probe::{video_probe, VideoProbeArgs};
use super::transcode::{
    select_encoder, select_webm_audio, transcode_video, VideoTranscodeArgs, WebmAudioEncoder,
};
use crate::sidecar;
use media_core::video::args::{build_transcode_args, RateMode, TranscodeParams};
use media_native::cancel::{TaskGuard, TaskRegistry};
use media_ports::{ErrorCode, ToolError};
use std::path::{Path, PathBuf};

fn regression_sidecars() -> Option<(PathBuf, PathBuf)> {
    let programs = (
        sidecar::binary_path("ffmpeg"),
        sidecar::binary_path("ffprobe"),
    );
    if let Some(expected) = std::env::var_os("MEDIA_TOOLBOX_TEST_SIDECAR_DIR") {
        let expected = Path::new(&expected).canonicalize().unwrap();
        for program in [&programs.0, &programs.1] {
            let resolved = program.as_ref().expect("缺少桌面发布用 sidecar");
            assert_eq!(resolved.parent().unwrap().canonicalize().unwrap(), expected);
        }
        let status = sidecar::probe();
        assert!(status.ffmpeg_ok && status.ffprobe_ok);
        assert!(!status.gpl_risk);
    }
    programs.0.zip(programs.1)
}

fn allow_skipping_video_regression(reason: &str) {
    assert!(
        std::env::var_os("MEDIA_TOOLBOX_TEST_SIDECAR_DIR").is_none(),
        "{reason}"
    );
    eprintln!("Skipping: {reason}");
}

#[test]
fn test_publish_video_output_failure_and_cancel_leave_no_partial_file() {
    let dir = std::env::temp_dir().join(format!("mt-video-stage-failure-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let output = dir.join("converted.mp4");
    for error in [
        ToolError::new(ErrorCode::EncodeFailed, &[]),
        ToolError::cancelled(),
    ] {
        let code = error.code;
        let result = publish_video_output(&output, |staged| {
            assert_eq!(staged.extension(), output.extension());
            std::fs::write(staged, b"partial").unwrap();
            assert!(!output.exists());
            Err(error)
        });
        assert_eq!(result.unwrap_err().code, code);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
    }
    std::fs::remove_dir(&dir).unwrap();
}

#[test]
fn test_publish_video_output_only_replaces_existing_output_on_success() {
    let dir = std::env::temp_dir().join(format!("mt-video-stage-success-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let output = dir.join("converted.webm");
    std::fs::write(&output, b"original").unwrap();
    let result = publish_video_output(&output, |staged| {
        std::fs::write(staged, b"partial").unwrap();
        Err(ToolError::cancelled())
    });
    assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
    assert_eq!(std::fs::read(&output).unwrap(), b"original");
    publish_video_output(&output, |staged| {
        std::fs::write(staged, b"finished").unwrap();
        assert_eq!(std::fs::read(&output).unwrap(), b"original");
        Ok(())
    })
    .unwrap();
    assert_eq!(std::fs::read(&output).unwrap(), b"finished");
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    std::fs::remove_file(&output).unwrap();
    std::fs::remove_dir(&dir).unwrap();
}

#[test]
fn select_encoder_lgpl_prefers_hardware() {
    let encoders = ["h264_videotoolbox".into()];
    assert_eq!(
        select_encoder(&encoders, "mp4").unwrap().as_deref(),
        Some("h264_videotoolbox")
    );
}

#[test]
fn select_encoder_lgpl_no_h264_errors() {
    assert!(select_encoder(&[], "mp4").is_err());
}

#[test]
fn select_encoder_webm_uses_vp9() {
    let encoders = ["libvpx-vp9".into()];
    assert_eq!(
        select_encoder(&encoders, "webm").unwrap().as_deref(),
        Some("libvpx-vp9")
    );
}

#[test]
fn select_webm_audio_uses_available_encoder_in_preference_order() {
    let mut encoders = Vec::new();
    assert_eq!(
        select_webm_audio(&encoders).unwrap_err().code,
        ErrorCode::CodecUnsupported
    );
    encoders.push("opus".into());
    assert_eq!(
        select_webm_audio(&encoders).unwrap(),
        WebmAudioEncoder::NativeOpus
    );
    encoders.push("libvorbis".into());
    assert_eq!(
        select_webm_audio(&encoders).unwrap(),
        WebmAudioEncoder::LibVorbis
    );
    encoders.push("libopus".into());
    assert_eq!(
        select_webm_audio(&encoders).unwrap(),
        WebmAudioEncoder::LibOpus
    );
}

#[test]
fn webm_transcode_preserves_audio_with_available_sidecar_encoders() {
    use std::process::Command;

    let Some((ffmpeg, ffprobe)) = regression_sidecars() else {
        eprintln!("Skipping: FFmpeg and ffprobe are required");
        return;
    };
    let encoders = sidecar::video_encoders(&ffmpeg);
    let Ok(video_encoder) = select_encoder(&encoders, "webm") else {
        allow_skipping_video_regression("FFmpeg has no VP9 encoder");
        return;
    };
    if select_webm_audio(&encoders).is_err() {
        allow_skipping_video_regression("FFmpeg has no WebM audio encoder");
        return;
    }
    let fixture =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/sample.mp4");
    let dst = std::env::temp_dir().join(format!("mt-webm-audio-{}.webm", std::process::id()));

    // Exercise every compatible encoder this exact FFmpeg build advertises.
    // This covers BtbN libopus/libvorbis builds and macOS native Opus fallback.
    for (encoder, expected) in [
        (WebmAudioEncoder::LibOpus, "opus"),
        (WebmAudioEncoder::LibVorbis, "vorbis"),
        (WebmAudioEncoder::NativeOpus, "opus"),
    ] {
        if !encoders.iter().any(|e| e == encoder.as_str()) {
            continue;
        }
        let params = TranscodeParams {
            rate_mode: RateMode::Bitrate,
            hardware_encoder: video_encoder.clone(),
            audio_encoder: Some(encoder.as_str().into()),
            container: "webm".into(),
            ..TranscodeParams::default_h264()
        };
        let argv =
            build_transcode_args(&params, &fixture.to_string_lossy(), &dst.to_string_lossy())
                .unwrap();
        let render = Command::new(&ffmpeg).args(argv).output().unwrap();
        let probe = Command::new(&ffprobe)
            .args([
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=codec_name",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
            ])
            .arg(&dst)
            .output()
            .unwrap();
        let _ = std::fs::remove_file(&dst);

        assert!(
            render.status.success(),
            "{encoder:?}: {}",
            String::from_utf8_lossy(&render.stderr)
        );
        assert!(
            probe.status.success(),
            "{}",
            String::from_utf8_lossy(&probe.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&probe.stdout).trim(), expected);
    }
}

/// 用本机 ffprobe（PATH 兜底）真实探测 fixture；无 ffprobe 自动跳过。
#[test]
fn video_probe_reads_fixture_metadata() {
    if sidecar::binary_path("ffprobe").is_none() {
        eprintln!("跳过：PATH 中没有 ffprobe");
        return;
    }
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap();
    let fixture = root.join("tests/fixtures/sample.mp4");
    let r = video_probe(VideoProbeArgs {
        input_path: fixture.to_string_lossy().into_owned(),
    });
    assert!(r.is_ok(), "{:?}", r.err());
    let p = r.unwrap();
    assert_eq!(p.width, 320);
    assert_eq!(p.height, 240);
    assert!(p.duration_sec > 0.9 && p.duration_sec < 1.1);
    assert!(p.has_audio);
}

#[test]
fn rotated_video_transcode_uses_display_dimensions_and_can_retry_after_cancel() {
    let Some((ffmpeg, ffprobe)) = regression_sidecars() else {
        eprintln!("Skipping: FFmpeg and ffprobe are required");
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let fixture =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/sample.mp4");
    let source = dir.path().join("旋转 样例.mp4");
    let remux = std::process::Command::new(&ffmpeg)
        .args(["-v", "error", "-display_rotation", "90", "-i"])
        .arg(fixture)
        .args(["-map", "0", "-c", "copy"])
        .arg(&source)
        .output()
        .unwrap();
    assert!(
        remux.status.success(),
        "{}",
        String::from_utf8_lossy(&remux.stderr)
    );

    let input_path = source.to_string_lossy().into_owned();
    let probe = video_probe(VideoProbeArgs {
        input_path: input_path.clone(),
    })
    .unwrap();
    assert_eq!((probe.width, probe.height), (240, 320));
    assert!(probe.format_name.split(',').any(|name| name == "mp4"));

    if select_encoder(&sidecar::video_encoders(&ffmpeg), "webm").is_err() {
        allow_skipping_video_regression("FFmpeg has no VP9 encoder");
        return;
    }
    let args = VideoTranscodeArgs {
        input_path,
        container: "webm".into(),
        bitrate_mbps: 1.0,
        scale_percent: 50,
        fps: None,
        keep_audio: false,
        task_id: "rotated-video-retry".into(),
    };
    {
        let guard = TaskGuard::new(&args.task_id);
        let result = transcode_video(&args, guard.token(), &|_| {
            assert!(TaskRegistry::global().cancel(&args.task_id));
        });
        assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    let guard = TaskGuard::new(&args.task_id);
    let result = transcode_video(&args, guard.token(), &|_| {}).unwrap();
    assert_eq!((result.out_width, result.out_height), (120, 160));
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    let encoded = std::process::Command::new(ffprobe)
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,sample_aspect_ratio",
            "-of",
            "csv=p=0",
        ])
        .arg(&result.output_path)
        .output()
        .unwrap();
    assert!(
        encoded.status.success(),
        "{}",
        String::from_utf8_lossy(&encoded.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&encoded.stdout).trim(),
        "120,160,1:1"
    );
}
