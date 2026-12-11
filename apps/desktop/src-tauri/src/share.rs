//! The portal and pixel buffers live on their own thread so picking a window or
//! copying a large frame cannot stall the call's audio and ICE clock.
use crate::calls::{CallEvent, EventSink};
use pingo_media::{
    rtc::Command,
    video::{
        capture::{CaptureOptions, CapturedFrame, PixelFormat, ScreenCapturer},
        encode::VideoMode,
        simulcast::{VideoPublishConfig, VideoSource},
    },
};
use serde::Deserialize;
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time::{Instant, Interval},
};

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Choose,
    Stop,
    SetMode,
}
#[derive(Clone, Copy, Deserialize, Debug)]
pub enum Mode {
    Text,
    Motion,
}
impl From<Mode> for VideoMode {
    fn from(mode: Mode) -> Self {
        match mode {
            Mode::Text => Self::Text,
            Mode::Motion => Self::Motion,
        }
    }
}

pub type Preview = Arc<dyn Fn(u32, u32, &[u8]) + Send + Sync>;
pub(crate) enum Control {
    User(Action, Mode),
    Failed(String),
}
pub(crate) struct Share {
    pub controls: mpsc::UnboundedSender<Control>,
}

type Screen = Box<dyn ScreenCapturer>;
type Prepared = (Screen, CapturedFrame);
struct Picker {
    cancel: oneshot::Sender<()>,
    ready: JoinHandle<Result<Prepared, String>>,
}

impl Picker {
    fn open(source: Result<Screen, String>) -> Self {
        let (cancel, cancelled) = oneshot::channel();
        let ready = tokio::spawn(async move {
            let mut capture = source?;
            let result = tokio::select! {
                _ = cancelled => Err("Screen selection cancelled.".into()),
                result = first_frame(capture.as_mut()) => result,
            };
            match result {
                Ok(frame) => Ok((capture, frame)),
                Err(error) => {
                    let _ = capture.stop().await;
                    Err(error)
                }
            }
        });
        Self { cancel, ready }
    }

    async fn close(self) {
        let _ = self.cancel.send(());
        if let Ok(Ok((mut capture, _))) = self.ready.await {
            let _ = capture.stop().await;
        }
    }
}

async fn first_frame(capture: &mut dyn ScreenCapturer) -> Result<CapturedFrame, String> {
    capture
        .start(CaptureOptions {
            source: "desktop".into(),
            max_fps: 60,
            ..Default::default()
        })
        .await
        .map_err(|e| e.to_string())?;
    // Commit a replacement only after its first usable frame.
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            if let Some(frame) = capture
                .next_frame(Duration::ZERO)
                .map_err(|e| e.to_string())?
            {
                frame.validate().map_err(|e| e.to_string())?;
                return Ok::<_, String>(frame);
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .map_err(|_| "The selected source did not deliver a frame.".to_owned())?
}

fn screen(_headless: bool) -> Result<Screen, String> {
    #[cfg(debug_assertions)]
    if _headless {
        return Ok(Box::new(
            pingo_media::video::capture::synthetic::SyntheticScreen::new(320, 180, true)
                .map_err(|e| e.to_string())?,
        ));
    }
    #[cfg(target_os = "linux")]
    return Ok(Box::new(
        pingo_media::video::capture::linux::PortalScreen::default(),
    ));
    #[cfg(not(target_os = "linux"))]
    Err("Desktop screen capture is available on Linux. Use the web app to present on this platform.".into())
}

fn config(frame: &CapturedFrame, mode: VideoMode) -> VideoPublishConfig {
    let (width, height) = mode.max_size();
    let scale = (f64::from(width) / f64::from(frame.width))
        .min(f64::from(height) / f64::from(frame.height))
        .min(1.0);
    let dimension = |value| ((f64::from(value) * scale) as u32 & !1).max(2);
    VideoPublishConfig::screen(dimension(frame.width), dimension(frame.height), mode)
}

fn preview(frame: &CapturedFrame, sink: &Preview) {
    // Limit local IPC independently of the outgoing resolution and frame rate.
    let scale = (640.0 / f64::from(frame.width))
        .min(360.0 / f64::from(frame.height))
        .min(1.0);
    let width = ((f64::from(frame.width) * scale) as u32).max(1);
    let height = ((f64::from(frame.height) * scale) as u32).max(1);
    let mut pixels = Vec::with_capacity((width * height * 4) as usize);
    for y in 0..height {
        let row = (y * frame.height / height) as usize * frame.stride;
        for x in 0..width {
            let at = row + (x * frame.width / width) as usize * 4;
            let [a, g, b, _] = frame.data[at..at + 4].try_into().unwrap();
            pixels.extend_from_slice(&match frame.format {
                PixelFormat::Bgrx => [b, g, a, 255],
                PixelFormat::Rgbx => [a, g, b, 255],
            });
        }
    }
    sink(width, height, &pixels);
}

impl Share {
    pub fn spawn(
        commands: mpsc::Sender<Command>,
        sink: EventSink,
        id: String,
        preview_sink: Option<Preview>,
        headless: bool,
    ) -> std::io::Result<Self> {
        let (controls, receiver) = mpsc::unbounded_channel();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        std::thread::Builder::new()
            .name("pingo-screen-share".into())
            .spawn(move || {
                runtime.block_on(run(receiver, commands, sink, id, preview_sink, headless));
            })?;
        Ok(Self { controls })
    }
}

fn frame_clock(mode: VideoMode) -> Interval {
    let mut clock = tokio::time::interval(Duration::from_secs_f64(1.0 / f64::from(mode.fps())));
    clock.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    clock
}

struct Presentation {
    capture: Screen,
    frame: CapturedFrame,
    config: Option<VideoPublishConfig>,
    last_send: Option<Instant>,
    last_preview: Option<Instant>,
}

impl Presentation {
    fn new((capture, frame): Prepared) -> Self {
        Self {
            capture,
            frame,
            config: None,
            last_send: None,
            last_preview: None,
        }
    }

    async fn pump(
        &mut self,
        commands: &mpsc::Sender<Command>,
        preview_sink: Option<&Preview>,
        mode: VideoMode,
        epoch: Instant,
    ) -> Result<(), String> {
        let fresh = self
            .capture
            .next_frame(Duration::ZERO)
            .map_err(|e| e.to_string())?;
        let mut dirty = fresh.is_some();
        if let Some(frame) = fresh {
            frame.validate().map_err(|e| e.to_string())?;
            self.frame = frame;
        }
        let next = config(&self.frame, mode);
        if self.config.as_ref() != Some(&next) {
            commands
                .send(Command::PublishVideo {
                    source: VideoSource::Screen,
                    config: Some(next.clone()),
                })
                .await
                .map_err(|_| "The call ended.".to_owned())?;
            self.config = Some(next);
            dirty = true;
        }

        // A still image needs retransmission after encoder startup. Leave room
        // in the RTC command queue for audio and controls even with a 4K source.
        let heartbeat = self
            .last_send
            .is_none_or(|sent| sent.elapsed() >= Duration::from_secs(1));
        if (dirty || heartbeat)
            && commands.max_capacity() - commands.capacity() < 2
            && let Ok(slot) = commands.try_reserve()
        {
            // Each portal source has its own clock. RTC needs one timeline across switches.
            self.frame.timestamp = epoch.elapsed();
            slot.send(Command::VideoFrame {
                source: VideoSource::Screen,
                frame: Box::new(self.frame.clone()),
            });
            self.last_send = Some(Instant::now());
        }
        if let Some(sink) = preview_sink
            && self
                .last_preview
                .is_none_or(|sent| sent.elapsed() >= Duration::from_millis(200))
        {
            preview(&self.frame, sink);
            self.last_preview = Some(Instant::now());
        }
        Ok(())
    }
}

async fn run(
    mut controls: mpsc::UnboundedReceiver<Control>,
    commands: mpsc::Sender<Command>,
    sink: EventSink,
    id: String,
    preview_sink: Option<Preview>,
    headless: bool,
) {
    let report = |sharing: bool, error: Option<String>| {
        sink(CallEvent {
            session_id: id.clone(),
            event: json!({"type":"screenShare","sharing":sharing,"message":error}),
        })
    };
    let mut active: Option<Presentation> = None;
    let mut picker: Option<Picker> = None;
    let mut mode = VideoMode::Text;
    let mut tick = frame_clock(mode);
    let epoch = Instant::now();
    loop {
        let error = tokio::select! {
            biased;
            _ = commands.closed() => break,
            next = controls.recv() => match next {
                None => break,
                Some(Control::User(Action::Choose, selected)) => {
                    mode = selected.into();
                    tick = frame_clock(mode);
                    if picker.is_none() {
                        picker = Some(Picker::open(screen(headless)));
                    }
                    continue;
                }
                Some(Control::User(Action::SetMode, selected)) => {
                    mode = selected.into();
                    tick = frame_clock(mode);
                    continue;
                }
                Some(Control::User(Action::Stop, _)) => None,
                Some(Control::Failed(message)) => Some(message),
            },
            result = async { (&mut picker.as_mut().unwrap().ready).await }, if picker.is_some() => {
                picker = None;
                match result.map_err(|e| e.to_string()).and_then(|result| result) {
                    Ok(prepared) => {
                        if let Some(mut old) = active.replace(Presentation::new(prepared)) {
                            let _ = old.capture.stop().await;
                        }
                        report(true, None);
                    }
                    Err(error) => report(active.is_some(), Some(error)),
                }
                continue;
            }
            _ = tick.tick(), if active.is_some() => {
                match active.as_mut().unwrap().pump(&commands, preview_sink.as_ref(), mode, epoch).await {
                    Ok(()) => continue,
                    Err(error) => Some(error),
                }
            }
        };
        if let Some(mut screen) = active.take() {
            let _ = screen.capture.stop().await;
            let _ = commands
                .send(Command::PublishVideo {
                    source: VideoSource::Screen,
                    config: None,
                })
                .await;
        }
        if let Some(pending) = picker.take() {
            pending.close().await;
        }
        report(false, error);
    }
    if let Some(mut screen) = active {
        let _ = screen.capture.stop().await;
    }
    if let Some(pending) = picker {
        pending.close().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pingo_media::video::capture::{CaptureFuture, Source};
    use std::sync::atomic::{AtomicBool, Ordering};

    struct OpenDialog {
        entered: Option<oneshot::Sender<()>>,
        closed: Arc<AtomicBool>,
    }
    impl ScreenCapturer for OpenDialog {
        fn list_sources(&self) -> CaptureFuture<'_, Vec<Source>> {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn start(&mut self, _: CaptureOptions) -> CaptureFuture<'_, ()> {
            self.entered.take().unwrap().send(()).unwrap();
            Box::pin(std::future::pending())
        }
        fn next_frame(&mut self, _: Duration) -> pingo_media::video::Result<Option<CapturedFrame>> {
            unreachable!("no frames before permission")
        }
        fn stop(&mut self) -> CaptureFuture<'_, ()> {
            self.closed.store(true, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }
    }

    #[tokio::test]
    async fn cancelling_an_open_picker_releases_its_session() {
        let (entered, pending) = oneshot::channel();
        let closed = Arc::new(AtomicBool::new(false));
        let picker = Picker::open(Ok(Box::new(OpenDialog {
            entered: Some(entered),
            closed: closed.clone(),
        })));
        pending.await.unwrap();
        picker.close().await;
        assert!(closed.load(Ordering::SeqCst));
    }
}
