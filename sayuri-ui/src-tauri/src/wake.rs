use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde_json::Value;
use sherpa_onnx::{
    KeywordSpotter, KeywordSpotterConfig, OfflineRecognizer, OfflineRecognizerConfig,
    OfflineTransducerModelConfig,
};
use tauri::{AppHandle, Emitter, Manager};

use crate::lifecycle::Intent;
use crate::resident::{is_wake_suppressed, publish_transition};

const SAMPLE_RATE: usize = 16_000;
const RING_BUFFER_SAMPLES: usize = SAMPLE_RATE * 15;
const PRE_ROLL_SAMPLES: usize = SAMPLE_RATE * 2;
const MIN_UTTERANCE_SAMPLES: usize = SAMPLE_RATE * 2;
const MAX_UTTERANCE_SAMPLES: usize = SAMPLE_RATE * 10;
const TRAILING_SILENCE_SAMPLES: usize = SAMPLE_RATE * 3 / 4;
const TAIL_SAMPLES: usize = SAMPLE_RATE / 5;
const VOICE_RMS_THRESHOLD: f32 = 0.008;

struct LinearResampler {
    source_rate: usize,
    samples: Vec<f32>,
    next_source_sample: f64,
}

struct CapturedUtterance {
    phrase: String,
    samples: Vec<f32>,
    last_voice_sample: usize,
    has_voice: bool,
    idle_timeout_seconds: u64,
}

struct CompletedUtterance {
    phrase: String,
    samples: Vec<f32>,
    idle_timeout_seconds: u64,
}

impl CapturedUtterance {
    fn new(phrase: String, ring: &VecDeque<f32>, idle_timeout_seconds: u64) -> Self {
        let start = ring.len().saturating_sub(PRE_ROLL_SAMPLES);
        let samples: Vec<f32> = ring.iter().skip(start).copied().collect();
        let has_voice = Self::is_voice(&samples);
        let last_voice_sample = if has_voice { samples.len() } else { 0 };
        Self {
            phrase,
            samples,
            last_voice_sample,
            has_voice,
            idle_timeout_seconds,
        }
    }

    fn is_voice(samples: &[f32]) -> bool {
        if samples.is_empty() {
            return false;
        }
        let mean_square =
            samples.iter().map(|sample| sample * sample).sum::<f32>() / samples.len() as f32;
        mean_square.sqrt() >= VOICE_RMS_THRESHOLD
    }

    fn append(&mut self, samples: &[f32]) -> Option<CompletedUtterance> {
        self.samples.extend_from_slice(samples);
        if Self::is_voice(samples) {
            self.has_voice = true;
            self.last_voice_sample = self.samples.len();
        }

        let sample_count = self.samples.len();
        let reached_endpoint = self.has_voice
            && sample_count >= MIN_UTTERANCE_SAMPLES
            && sample_count.saturating_sub(self.last_voice_sample) >= TRAILING_SILENCE_SAMPLES;
        if !reached_endpoint && sample_count < MAX_UTTERANCE_SAMPLES {
            return None;
        }

        if self.has_voice {
            self.samples.truncate(
                self.last_voice_sample
                    .saturating_add(TAIL_SAMPLES)
                    .min(sample_count),
            );
        }
        Some(CompletedUtterance {
            phrase: self.phrase.clone(),
            samples: std::mem::take(&mut self.samples),
            idle_timeout_seconds: self.idle_timeout_seconds,
        })
    }
}

#[derive(Default)]
pub struct WakeService {
    stream: Mutex<Option<cpal::Stream>>,
}

#[derive(Clone, Debug)]
struct WakeOptions {
    enabled: bool,
    input_device: Option<String>,
    threshold: f32,
    cooldown: Duration,
    idle_timeout_seconds: u64,
}

impl LinearResampler {
    fn new(source_rate: usize) -> Self {
        Self {
            source_rate,
            samples: Vec::new(),
            next_source_sample: 0.0,
        }
    }

    fn process(&mut self, input: &[f32]) -> Vec<f32> {
        self.samples.extend_from_slice(input);
        let step = self.source_rate as f64 / 16_000.0;
        let mut output = Vec::new();
        while self.next_source_sample + 1.0 < self.samples.len() as f64 {
            let left = self.next_source_sample.floor() as usize;
            let fraction = (self.next_source_sample - left as f64) as f32;
            output.push(self.samples[left] * (1.0 - fraction) + self.samples[left + 1] * fraction);
            self.next_source_sample += step;
        }

        let consumed =
            (self.next_source_sample.floor() as usize).min(self.samples.len().saturating_sub(1));
        if consumed > 0 {
            self.samples.drain(..consumed);
            self.next_source_sample -= consumed as f64;
        }
        output
    }

    fn reset(&mut self) {
        self.samples.clear();
        self.next_source_sample = 0.0;
    }
}

fn saved_document(app: &AppHandle) -> Result<Option<Value>, String> {
    let app_data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|err| format!("Could not resolve the wake settings directory: {err}"))?;
    let path = crate::settings_store::config_path(&app_data_dir);
    crate::settings_store::load(&path).map_err(|err| err.to_string())
}

fn wake_options(document: Option<&Value>) -> Result<WakeOptions, String> {
    let wake = document.and_then(|document| document.get("wake"));
    let enabled = wake
        .and_then(|wake| wake.get("enabled"))
        .and_then(Value::as_str)
        == Some("on");
    if !enabled {
        // Nothing below is read. A threshold out of range in a document that
        // never turned wake on is not a reason for the listener to report
        // itself unavailable — which is what returning `Err` here did, on every
        // launch of a machine that had simply never enabled it.
        return Ok(disabled_options());
    }
    let input_device = match wake.and_then(|wake| wake.get("inputDevice")) {
        None | Some(Value::Null) => None,
        Some(Value::String(name)) if name.trim().is_empty() => None,
        Some(Value::String(name)) => Some(name.trim().to_string()),
        Some(_) => return Err("The selected wake microphone setting is invalid.".to_string()),
    };
    let threshold = match wake.and_then(|wake| wake.get("threshold")) {
        None => 0.05,
        Some(value) => {
            let threshold = value
                .as_f64()
                .ok_or_else(|| "The wake detection threshold must be a number.".to_string())?;
            if !(0.0..=1.0).contains(&threshold) {
                return Err("The wake detection threshold must be between 0 and 1.".to_string());
            }
            threshold as f32
        }
    };
    let cooldown = match wake.and_then(|wake| wake.get("cooldownMs")) {
        None => Duration::from_millis(1200),
        Some(value) => {
            let milliseconds = value
                .as_u64()
                .filter(|value| (100..=10_000).contains(value))
                .ok_or_else(|| {
                    "Wake cooldown must be between 100 and 10000 milliseconds.".to_string()
                })?;
            Duration::from_millis(milliseconds)
        }
    };
    let idle_timeout_seconds = match document
        .and_then(|document| document.get("lifecycle"))
        .and_then(|lifecycle| lifecycle.get("idleTimeoutSeconds"))
    {
        None => 45,
        Some(value) => {
            let seconds = value.as_u64().ok_or_else(|| {
                "Idle timeout must be 0 or between 5 and 3600 seconds.".to_string()
            })?;
            if seconds != 0 && !(5..=3600).contains(&seconds) {
                return Err("Idle timeout must be 0 or between 5 and 3600 seconds.".to_string());
            }
            seconds
        }
    };

    Ok(WakeOptions {
        enabled,
        input_device,
        threshold,
        cooldown,
        idle_timeout_seconds,
    })
}

/// Where the vendored wake assets live, resolved when the app runs.
///
/// This used to be `env!("CARGO_MANIFEST_DIR")`, which bakes the *build
/// machine's* absolute source path into the binary. The app therefore found
/// `agent/wake` only on the machine that compiled it — move the repository and
/// every wake phrase reports as missing — and a packaged build, which has no
/// source tree at all, could never find one.
///
/// So the repository is walked up from the executable instead. A dev build
/// lands in `src-tauri/target/{debug,release}` and a release build sits beside
/// nothing in particular; the walk is what makes both resolve, and the source
/// tree this was compiled from is the last candidate rather than the only one.
fn wake_asset_root() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    // A packaged build ships the detector beside the agent, and the resource
    // directory is the only place it can be. Checked first because it is the
    // only candidate that exists on a machine without the repository.
    if let Some(root) = crate::python_env::bundled_root() {
        candidates.push(root.join("agent").join("wake"));
    }

    if let Ok(mut dir) = std::env::current_exe() {
        dir.pop();
        for _ in 0..6 {
            candidates.push(dir.join("agent").join("wake"));
            if !dir.pop() {
                break;
            }
        }
    }

    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("agent")
            .join("wake"),
    );

    candidates.into_iter().find(|root| root.is_dir())
}

fn asr_model_dir() -> Option<PathBuf> {
    let path = wake_asset_root()?.join("asr-offline");
    [
        "encoder-epoch-99-avg-1.int8.onnx",
        "decoder-epoch-99-avg-1.int8.onnx",
        "joiner-epoch-99-avg-1.int8.onnx",
        "tokens.txt",
    ]
    .iter()
    .all(|name| path.join(name).is_file())
    .then_some(path)
}

fn create_recognizer(model: &Path) -> Option<OfflineRecognizer> {
    let mut config = OfflineRecognizerConfig::default();
    config.model_config.transducer = OfflineTransducerModelConfig {
        encoder: Some(
            model
                .join("encoder-epoch-99-avg-1.int8.onnx")
                .to_string_lossy()
                .into(),
        ),
        decoder: Some(
            model
                .join("decoder-epoch-99-avg-1.int8.onnx")
                .to_string_lossy()
                .into(),
        ),
        joiner: Some(
            model
                .join("joiner-epoch-99-avg-1.int8.onnx")
                .to_string_lossy()
                .into(),
        ),
    };
    config.model_config.tokens = Some(model.join("tokens.txt").to_string_lossy().into());
    config.model_config.model_type = Some("zipformer".to_string());
    config.model_config.num_threads = 2;
    OfflineRecognizer::create(&config)
}

/// The letters of one word, lowercase, with punctuation and spacing gone.
///
/// The comparison that matters here is between a phrase the detector matched as
/// *tokens* and the same phrase a speech model wrote as *text*, so nothing about
/// the two can be assumed to agree — not spelling, not spacing, not casing.
fn letters_only(text: &str) -> String {
    text.chars()
        .filter(|ch| ch.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// Every word in `text`, as (letters, byte offset just past the word).
fn word_spans(text: &str) -> Vec<(String, usize)> {
    let mut spans = Vec::new();
    let mut start: Option<usize> = None;
    for (index, ch) in text.char_indices() {
        if ch.is_whitespace() {
            if let Some(begin) = start.take() {
                spans.push((letters_only(&text[begin..index]), index));
            }
        } else if start.is_none() {
            start = Some(index);
        }
    }
    if let Some(begin) = start {
        spans.push((letters_only(&text[begin..]), text.len()));
    }
    spans
}

fn edit_distance(a: &[char], b: &[char]) -> usize {
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    let mut current = vec![0usize; b.len() + 1];
    for (i, left) in a.iter().enumerate() {
        current[0] = i + 1;
        for (j, right) in b.iter().enumerate() {
            let substitute = previous[j] + usize::from(left != right);
            current[j + 1] = substitute.min(previous[j + 1] + 1).min(current[j] + 1);
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[b.len()]
}

/// Whether one written word could be the spoken run `target`.
///
/// The tolerance is generous on purpose and it is bounded, which is the whole
/// design: "Sayuri" is written by the transcription and "SAY REE" is what the
/// keyword file encodes, so an exact comparison would never strip anything.
/// `1 + len/3` accepts that pair (3 edits over 6 letters) and still refuses two
/// unrelated words of that length.
fn word_matches(word: &str, target: &str) -> bool {
    if word.is_empty() || target.is_empty() {
        return false;
    }
    let left: Vec<char> = word.chars().collect();
    let right: Vec<char> = target.chars().collect();
    edit_distance(&left, &right) <= 1 + right.len() / 3
}

/// Where the wake phrase ends in `words`, trying one written word against one or
/// two spoken ones and backtracking when a guess strands the rest of the phrase.
///
/// One written word against two spoken ones is not a guess: "Sayuri" is one word
/// in the transcript and `SAY` + `YOU` (or `SAY` + `REE`) in the keyword file,
/// and the reverse happens too when the transcription splits it.
fn phrase_end(
    words: &[(String, usize)],
    phrase: &[String],
    word_index: usize,
    phrase_index: usize,
) -> Option<usize> {
    if phrase_index == phrase.len() {
        return Some(words.get(word_index.saturating_sub(1)).map(|(_, end)| *end).unwrap_or(0));
    }
    let word = words.get(word_index)?;
    for take in 1..=2usize {
        if phrase_index + take > phrase.len() {
            continue;
        }
        let target: String = phrase[phrase_index..phrase_index + take].concat();
        if word_matches(&word.0, &target) {
            if let Some(end) = phrase_end(words, phrase, word_index + 1, phrase_index + take) {
                return Some(end);
            }
        }
    }
    None
}

/// Remove the wake phrase from the front of a captured transcript (ADR-0007 #6).
///
/// The ring buffer is two seconds of pre-roll, and the last thing spoken before
/// detection is the wake phrase itself — so the text the local model produces
/// begins with the words that triggered it. Handing that back as the request is
/// exactly the two-turn shape ADR-0007 refuses: a bare "Hey Sayuri" would become
/// "Yes, Master?" instead of a companion listening for the rest of the sentence.
///
/// Conservative in one direction only. When the phrase cannot be recognised at
/// the front, the transcript is returned untouched, because dropping a real
/// request is worse than answering a wake word; and an empty result is a *bare
/// wake*, not an error.
fn strip_wake_phrase(transcript: &str, phrase: &str) -> String {
    let phrase: Vec<String> = phrase
        .split_whitespace()
        .map(letters_only)
        .filter(|word| !word.is_empty())
        .collect();
    let trimmed = transcript.trim();
    if phrase.is_empty() || trimmed.is_empty() {
        return trimmed.to_string();
    }
    let words = word_spans(trimmed);
    match phrase_end(&words, &phrase, 0, 0) {
        Some(end) => trimmed[end..].trim().to_string(),
        None => trimmed.to_string(),
    }
}

fn transcribe(recognizer: &OfflineRecognizer, audio: &[f32]) -> Option<String> {
    if audio.is_empty() {
        return None;
    }
    let stream = recognizer.create_stream();
    stream.accept_waveform(SAMPLE_RATE as i32, audio);
    recognizer.decode(&stream);
    stream
        .get_result()
        .map(|result| result.text.trim().chars().take(2000).collect())
        .filter(|text: &String| !text.is_empty())
}

fn finish_wake(
    app: &AppHandle,
    lifecycle: &Arc<Mutex<crate::lifecycle::Lifecycle>>,
    utterance: CompletedUtterance,
    recognizer: &mut Option<OfflineRecognizer>,
    model_dir: Option<&PathBuf>,
) {
    let duration_ms = (utterance.samples.len() * 1000 / SAMPLE_RATE) as u64;
    let transcript = if let Some(recognizer) = recognizer.as_ref() {
        transcribe(recognizer, &utterance.samples)
    } else if let Some(model) = model_dir {
        *recognizer = create_recognizer(model);
        recognizer
            .as_ref()
            .and_then(|recognizer| transcribe(recognizer, &utterance.samples))
    } else {
        None
    };
    // The wake phrase is the last thing spoken before detection, so it is in the
    // capture by construction (see `strip_wake_phrase`).
    let text = transcript
        .as_deref()
        .map(|text| strip_wake_phrase(text, &utterance.phrase))
        .unwrap_or_default();
    // Only a missing model is an error. A wake that carried no usable request --
    // silence after the phrase, or a transcription that was nothing but the
    // phrase -- is a *normal* wake (ADR-0007 #6): the island shows listening and
    // she waits, rather than reporting a fault for a room that was quiet.
    if recognizer.is_none() {
        let message = if model_dir.is_some() {
            "The local wake transcription model could not be loaded."
        } else {
            "The local wake transcription model is unavailable."
        };
        eprintln!("[WAKE] {message}");
        let _ = app.emit("wake_error", serde_json::json!({"message": message}));
    }

    match lifecycle.lock() {
        Ok(mut lifecycle) => {
            let _ = publish_transition(app, &mut lifecycle, Intent::UtteranceHandedOff);
        }
        Err(err) => eprintln!("[WAKE] lifecycle lock poisoned: {err}"),
    }
    if let Err(err) = app.emit(
        "wake",
        serde_json::json!({
            "phrase": utterance.phrase,
            "utteranceCaptured": !text.is_empty(),
            "durationMs": duration_ms,
            "utteranceText": text,
            "idleTimeoutSeconds": utterance.idle_timeout_seconds,
        }),
    ) {
        eprintln!("[WAKE] could not publish the captured utterance: {err}");
    }
}

fn publish_uncaptured_wake(
    app: &AppHandle,
    lifecycle: &Arc<Mutex<crate::lifecycle::Lifecycle>>,
    utterance: CompletedUtterance,
) {
    let duration_ms = (utterance.samples.len() * 1000 / SAMPLE_RATE) as u64;
    match lifecycle.lock() {
        Ok(mut lifecycle) => {
            let _ = publish_transition(app, &mut lifecycle, Intent::UtteranceHandedOff);
        }
        Err(err) => eprintln!("[WAKE] lifecycle lock poisoned: {err}"),
    }
    if let Err(err) = app.emit(
        "wake",
        serde_json::json!({
            "phrase": utterance.phrase,
            "utteranceCaptured": false,
            "durationMs": duration_ms,
            "idleTimeoutSeconds": utterance.idle_timeout_seconds,
        }),
    ) {
        eprintln!("[WAKE] could not publish the wake fallback: {err}");
    }
}

fn start_transcription_worker(
    app: AppHandle,
    lifecycle: Arc<Mutex<crate::lifecycle::Lifecycle>>,
    receiver: Receiver<CompletedUtterance>,
) -> Result<(), String> {
    std::thread::Builder::new()
        .name("wake-transcription".to_string())
        .spawn(move || {
            let model_dir = asr_model_dir();
            let mut recognizer = None;
            while let Ok(utterance) = receiver.recv() {
                finish_wake(
                    &app,
                    &lifecycle,
                    utterance,
                    &mut recognizer,
                    model_dir.as_ref(),
                );
            }
        })
        .map(|_| ())
        .map_err(|err| format!("Could not start the wake transcription worker: {err}"))
}

pub fn input_devices() -> Result<Vec<String>, String> {
    let host = cpal::default_host();
    let devices = host.input_devices().map_err(|err| err.to_string())?;
    let mut names = devices
        .map(|device| device.name().map_err(|err| err.to_string()))
        .collect::<Result<Vec<_>, _>>()?;
    names.sort_by_key(|name| name.to_lowercase());
    names.dedup();
    Ok(names)
}

pub fn apply_saved_config(app: &AppHandle) -> Result<(), String> {
    let document = saved_document(app)?;
    let options = wake_options(document.as_ref())?;
    let service = app.state::<WakeService>();
    let mut stream = service
        .stream
        .lock()
        .map_err(|err| format!("Wake service lock poisoned: {err}"))?;

    stream.take();
    if !options.enabled {
        return Ok(());
    }

    start(app, options, &mut stream)
}

pub fn model_dir() -> Option<PathBuf> {
    let mut candidates = vec![wake_asset_root()?.join("sherpa-kws")];
    if let Some(override_dir) = std::env::var_os("LUMINE_WAKE_MODEL_DIR") {
        candidates.insert(0, PathBuf::from(override_dir));
    }

    candidates.into_iter().find_map(|root| {
        std::fs::read_dir(root).ok()?.find_map(|entry| {
            let path = entry.ok()?.path();
            let has_model_files = [
                "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx",
                "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx",
                "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx",
                "tokens.txt",
            ]
            .iter()
            .all(|name| path.join(name).is_file());
            (path.is_dir() && has_model_files).then_some(path)
        })
    })
}

/// The options for a document that has wake turned off.
fn disabled_options() -> WakeOptions {
    WakeOptions {
        enabled: false,
        input_device: None,
        threshold: 0.05,
        cooldown: Duration::from_millis(1200),
        idle_timeout_seconds: 45,
    }
}

/// The keywords file the listener loads.
///
/// A keywords file holds *tokens*, not words — `▁HE Y ▁SAY ▁YOU` — so it
/// cannot be generated from the phrase list without a grapheme-to-phoneme step
/// the detector does not have. It is therefore one named file, not a mapping
/// from the settings screen's phrases.
///
/// Which file is current is a measured decision, recorded in
/// `docs/phase-1-pre-flight.md` under Q2 (2026-11-20: the target is the
/// Japanese "Sayuri", and the voice-tuned phrase list is what detects the
/// user's own saved voice sample as `HEY SAY YOU`). The other file,
/// `keywords_sayuri.txt` (`▁HE Y ▁SAY ▁RE E`), is the historical list the
/// Q2 bench measured — `q2_piper_vmicro_bench.txt` names it and reports
/// `HEY SAY REE`. Changing this constant changes what she listens for, so it
/// is the one place both benches and this listener have to agree.
const KEYWORDS_FILE: &str = "keywords_actual_voice.txt";

/// The keywords file to load, or `None` when this checkout has no assets.
fn keyword_file() -> Option<PathBuf> {
    let path = wake_asset_root()?.join(KEYWORDS_FILE);
    path.is_file().then_some(path)
}

fn create_spotter(model: &Path, keywords: &Path, threshold: f32) -> Option<KeywordSpotter> {
    let mut config = KeywordSpotterConfig::default();
    config.model_config.transducer.encoder = Some(
        model
            .join("encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx")
            .to_string_lossy()
            .into(),
    );
    config.model_config.transducer.decoder = Some(
        model
            .join("decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx")
            .to_string_lossy()
            .into(),
    );
    config.model_config.transducer.joiner = Some(
        model
            .join("joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx")
            .to_string_lossy()
            .into(),
    );
    config.model_config.tokens = Some(model.join("tokens.txt").to_string_lossy().into());
    config.keywords_file = Some(keywords.to_string_lossy().into());
    config.keywords_score = 2.0;
    config.keywords_threshold = threshold;
    KeywordSpotter::create(&config)
}

fn start(
    app: &AppHandle,
    options: WakeOptions,
    active_stream: &mut Option<cpal::Stream>,
) -> Result<(), String> {
    let lifecycle = app
        .state::<Arc<Mutex<crate::lifecycle::Lifecycle>>>()
        .inner()
        .clone();
    let model = model_dir().ok_or_else(|| "Wake model directory was not found.".to_string())?;
    let keywords =
        keyword_file().ok_or_else(|| "Wake phrase list was not found.".to_string())?;
    let spotter = create_spotter(&model, &keywords, options.threshold)
        .ok_or_else(|| "Could not create the wake keyword spotter.".to_string())?;
    let stream = spotter.create_stream();
    let host = cpal::default_host();
    let device = if let Some(selected_name) = options.input_device.as_deref() {
        host.input_devices()
            .map_err(|err| err.to_string())?
            .find_map(|device| {
                device
                    .name()
                    .ok()
                    .filter(|name| name.eq_ignore_ascii_case(selected_name))
                    .map(|_| device)
            })
            .ok_or_else(|| format!("Wake microphone '{selected_name}' is not available. Choose another microphone in Settings."))?
    } else {
        host.default_input_device()
            .ok_or_else(|| "No default microphone is available.".to_string())?
    };
    let supported = device
        .supported_input_configs()
        .map_err(|err| err.to_string())?
        .filter(|range| range.sample_format() == cpal::SampleFormat::F32)
        .min_by_key(|range| {
            let min = range.min_sample_rate().0;
            let max = range.max_sample_rate().0;
            if (SAMPLE_RATE as u32) < min {
                min - SAMPLE_RATE as u32
            } else if (SAMPLE_RATE as u32) > max {
                SAMPLE_RATE as u32 - max
            } else {
                0
            }
        })
        .ok_or_else(|| {
            "The selected microphone does not expose a 32-bit float input.".to_string()
        })?;
    let sample_rate =
        (SAMPLE_RATE as u32).clamp(supported.min_sample_rate().0, supported.max_sample_rate().0);
    let mut config = supported
        .with_sample_rate(cpal::SampleRate(sample_rate))
        .config();
    config.buffer_size = cpal::BufferSize::Default;
    let source_rate = config.sample_rate.0 as usize;

    let (utterance_tx, utterance_rx) = mpsc::sync_channel(1);
    start_transcription_worker(app.clone(), lifecycle.clone(), utterance_rx)?;

    let app_for_audio = app.clone();
    let app_for_error = app.clone();
    let lifecycle_for_audio = lifecycle;
    let channels = config.channels as usize;
    let mut ring = VecDeque::<f32>::with_capacity(RING_BUFFER_SAMPLES);
    let mut capture: Option<CapturedUtterance> = None;
    let mut cooldown = Instant::now() - Duration::from_secs(5);
    let mut resampler = LinearResampler::new(source_rate);
    let mut was_suppressed = false;
    let stream_handle = device.build_input_stream(
        &config,
        move |data: &[f32], _| {
            if is_wake_suppressed() {
                if !was_suppressed {
                    spotter.reset(&stream);
                    resampler.reset();
                    ring.clear();
                    capture = None;
                    // ADR-0009 #4, at the observer rather than only at the
                    // setter: this is the line that answers "she did not wake
                    // and there is no `wake` record" — the flag was up, and
                    // this is why. Emitted on the flip, so once per session
                    // and never per audio block.
                    eprintln!(
                        "[WAKE] listener muted: {}",
                        crate::resident::wake_suppression_reason()
                    );
                }
                was_suppressed = true;
                return;
            }
            if was_suppressed {
                spotter.reset(&stream);
                resampler.reset();
                ring.clear();
                capture = None;
                was_suppressed = false;
            }
            let mono: Vec<f32> = if channels <= 1 {
                data.to_vec()
            } else {
                data.chunks(channels)
                    .map(|frame| frame.iter().sum::<f32>() / frame.len() as f32)
                    .collect()
            };
            let resampled = resampler.process(&mono);
            for sample in &resampled {
                ring.push_back(*sample);
                if ring.len() > RING_BUFFER_SAMPLES {
                    ring.pop_front();
                }
            }
            if let Some(active_capture) = capture.as_mut() {
                if let Some(utterance) = active_capture.append(&resampled) {
                    match utterance_tx.try_send(utterance) {
                        Ok(()) => {}
                        Err(TrySendError::Full(utterance)) => {
                            let _ = app_for_audio.emit(
                                "wake_error",
                                serde_json::json!({"message": "A previous wake request is still being transcribed."}),
                            );
                            publish_uncaptured_wake(
                                &app_for_audio,
                                &lifecycle_for_audio,
                                utterance,
                            );
                        }
                        Err(TrySendError::Disconnected(utterance)) => {
                            let _ = app_for_audio.emit(
                                "wake_error",
                                serde_json::json!({"message": "The wake transcription worker stopped."}),
                            );
                            publish_uncaptured_wake(
                                &app_for_audio,
                                &lifecycle_for_audio,
                                utterance,
                            );
                        }
                    }
                    capture = None;
                    cooldown = Instant::now();
                    spotter.reset(&stream);
                }
                return;
            }
            if !resampled.is_empty() {
                stream.accept_waveform(SAMPLE_RATE as i32, &resampled);
            }
            while spotter.is_ready(&stream) {
                spotter.decode(&stream);
            }
            if let Some(result) = spotter.get_result(&stream) {
                if !result.keyword.trim().is_empty()
                    && cooldown.elapsed() >= options.cooldown
                {
                    match lifecycle_for_audio.lock() {
                        Ok(mut lifecycle) => {
                            let _ = publish_transition(&app_for_audio, &mut lifecycle, Intent::Wake);
                        }
                        Err(err) => eprintln!("[WAKE] lifecycle lock poisoned: {err}"),
                    }
                    capture = Some(CapturedUtterance::new(
                        result.keyword,
                        &ring,
                        options.idle_timeout_seconds,
                    ));
                    spotter.reset(&stream);
                }
            }
        },
        move |err| {
            app_for_error
                .emit("wake_error", serde_json::json!({"message": err.to_string()}))
                .ok();
        },
        None,
    ).map_err(|err| err.to_string())?;
    stream_handle.play().map_err(|err| err.to_string())?;
    *active_stream = Some(stream_handle);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        asr_model_dir, create_recognizer, create_spotter, keyword_file, model_dir,
        strip_wake_phrase, transcribe, wake_asset_root, CapturedUtterance, LinearResampler,
        MAX_UTTERANCE_SAMPLES, SAMPLE_RATE,
    };
    use std::collections::VecDeque;
    use std::path::PathBuf;

    /// A bundled asset, or `None` when this checkout has no wake assets.
    ///
    /// `agent/wake` holds ~200 MB of vendored models, voices and clips and is
    /// deliberately untracked (see `.gitignore`), so a fresh clone has none of
    /// it. These tests report a skip rather than a failure there: an asset we
    /// chose not to commit cannot be a regression, and a suite that goes red on
    /// a clean checkout teaches people to ignore it.
    fn bundled(relative: &[&str]) -> Option<PathBuf> {
        let root = wake_asset_root()?;
        let path = relative.iter().fold(root, |acc, part| acc.join(part));
        path.is_file().then_some(path)
    }

    fn skip(asset: &str) {
        eprintln!("skipped: {asset} is not in this checkout; see agent/wake/README.md");
    }

    #[test]
    fn resolves_the_bundled_wake_model_from_the_project_root() {
        let Some(model) = model_dir() else {
            skip("the sherpa-onnx KWS model");
            return;
        };
        assert!(model
            .join("encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx")
            .is_file());
    }

    #[test]
    fn bundled_detector_recognizes_the_current_voice_tuned_wake_phrase() {
        let Some(model) = model_dir() else {
            skip("the sherpa-onnx KWS model");
            return;
        };
        // Which *file* is loaded is half this test. It is a measured choice
        // rather than a default: the 2026-11-20 record in
        // `docs/phase-1-pre-flight.md` selects the voice-tuned list, and the
        // other file is the historical `SAY RE E` spelling the Q2 bench
        // measured. A rename of either has to be a decision someone made in
        // both places, so the name is asserted rather than inferred.
        let keywords = keyword_file().expect("the current keywords file should be present");
        assert_eq!(
            keywords.file_name().and_then(|name| name.to_str()),
            Some("keywords_actual_voice.txt"),
            "the listener and the recorded Q2 evidence must name the same keywords file"
        );
        let Some(clip) = bundled(&["clips", "pos_hey_sayuri_whats_the_weather.wav"]) else {
            skip("the reference clip");
            return;
        };
        let spotter = create_spotter(&model, &keywords, 0.05).expect("wake model should load");
        let wave = sherpa_onnx::Wave::read(&clip.to_string_lossy())
            .expect("bundled wake sample should load");
        let mut resampler = LinearResampler::new(wave.sample_rate() as usize);
        let audio = resampler.process(wave.samples());
        let stream = spotter.create_stream();
        let mut detected = String::new();

        for block in audio.chunks(320) {
            stream.accept_waveform(SAMPLE_RATE as i32, block);
            while spotter.is_ready(&stream) {
                spotter.decode(&stream);
            }
            if let Some(result) = spotter.get_result(&stream) {
                if !result.keyword.is_empty() {
                    detected = result.keyword;
                    break;
                }
            }
        }

        // Derived from the keywords file rather than written out here, so
        // changing what she listens for cannot leave this asserting the old
        // spelling. `▁HE Y ▁SAY ▁YOU` is sentencepiece's spelling of three
        // words: `▁` opens a word and the tokens after it continue it, which
        // is why `Y` joins `HE` and `E` joins `RE`. Joining that way is what
        // makes this line agree with what the detector reports — the recorded
        // runs say `HEY SAY YOU` and `HEY SAY REE`, both of which this
        // produces from their own file.
        let expected = std::fs::read_to_string(&keywords)
            .expect("the keywords file should read")
            .lines()
            .next()
            .map(|line| {
                let mut words: Vec<String> = Vec::new();
                for token in line.split_whitespace() {
                    let opens_word = token.starts_with('▁');
                    let text = token.trim_start_matches('▁');
                    if opens_word || words.is_empty() {
                        words.push(text.to_string());
                    } else if let Some(last) = words.last_mut() {
                        last.push_str(text);
                    }
                }
                words.join(" ")
            })
            .filter(|line| !line.is_empty())
            .expect("the keywords file should hold a phrase");
        assert_eq!(
            detected, expected,
            "the detector should fire on the phrase the current keywords file names"
        );
    }

    #[test]
    fn resamples_consecutive_48khz_blocks_to_16khz_without_dropping_the_boundary() {
        let mut resampler = LinearResampler::new(48_000);
        let first = resampler.process(&vec![0.25; 480]);
        let second = resampler.process(&vec![0.25; 480]);

        assert_eq!(first.len() + second.len(), 320);
        assert!(first
            .iter()
            .chain(&second)
            .all(|sample| (*sample - 0.25).abs() < 1e-6));
    }

    #[test]
    fn resolves_the_bundled_offline_transcription_model() {
        let Some(model) = asr_model_dir() else {
            skip("the offline ASR model");
            return;
        };
        assert!(model.join("encoder-epoch-99-avg-1.int8.onnx").is_file());
    }

    #[test]
    fn transcribes_a_bundled_spoken_request_with_the_offline_model() {
        let Some(model) = asr_model_dir() else {
            skip("the offline ASR model");
            return;
        };
        let Some(clip) = bundled(&["clips", "pos_hey_sayuri_whats_the_weather.wav"]) else {
            skip("the reference clip");
            return;
        };
        let recognizer = create_recognizer(&model).expect("offline ASR model should load");
        let wave = sherpa_onnx::Wave::read(&clip.to_string_lossy())
            .expect("bundled wake sample should load");
        let mut resampler = LinearResampler::new(wave.sample_rate() as usize);
        let audio = resampler.process(wave.samples());
        let transcript =
            transcribe(&recognizer, &audio).expect("the spoken request should transcribe");

        assert!(
            transcript.to_lowercase().contains("weather"),
            "expected the spoken request to survive transcription, got: {transcript}"
        );
    }

    // ---- The wake phrase is in the capture, so it has to come back out ----

    #[test]
    fn the_wake_phrase_is_stripped_from_the_request_it_triggered() {
        // The detector reports the phrase as uppercase model tokens; the
        // transcription writes it the way a person spells it. These are the
        // measured shapes — `HEY SAY YOU` for the audio "Hey Sayuri" — and the
        // point of the test is that the pair is accepted.
        assert_eq!(
            strip_wake_phrase("Hey Sayuri, what's the weather?", "HEY SAY YOU"),
            "what's the weather?"
        );
        assert_eq!(
            strip_wake_phrase("hey say ree what is the weather", "HEY SAY REE"),
            "what is the weather"
        );
        // And the literal tokens, when the model splits the name that way.
        assert_eq!(
            strip_wake_phrase("ok say you open notepad", "O K SAY YOU"),
            "open notepad"
        );
        // Punctuation and case are the transcription's, not the phrase's.
        assert_eq!(
            strip_wake_phrase("Hey, Sayuri! play some music", "HEY SAY YOU"),
            "play some music"
        );
    }

    #[test]
    fn a_bare_wake_leaves_no_request() {
        // ADR-0007 #6: a wake with nothing after it is a normal wake, and this
        // is the function that decides it. An empty string is the answer that
        // makes the island listen rather than answer.
        for transcript in ["hey sayuri", "Hey Sayuri.", "hey say you", "  hey, sayuri  "] {
            assert_eq!(
                strip_wake_phrase(transcript, "HEY SAY YOU"),
                "",
                "{transcript}"
            );
        }
    }

    #[test]
    fn a_request_that_does_not_name_the_wake_phrase_is_left_alone() {
        // Conservative in one direction only: dropping a real request is worse
        // than answering a wake word, so an unrecognised front returns as it is.
        for transcript in [
            "what's the weather",
            "hey what's the weather",
            "open notepad and type hello",
            "sayuri",
        ] {
            assert_eq!(strip_wake_phrase(transcript, "HEY SAY YOU"), transcript);
        }
    }

    #[test]
    fn the_phrase_is_only_stripped_from_the_front() {
        assert_eq!(
            strip_wake_phrase("what's the weather, hey sayuri", "HEY SAY YOU"),
            "what's the weather, hey sayuri"
        );
    }

    #[test]
    fn stripping_survives_an_empty_phrase_or_transcript() {
        assert_eq!(strip_wake_phrase("", "HEY SAY YOU"), "");
        assert_eq!(strip_wake_phrase("hello", ""), "hello");
    }

    #[test]
    fn utterance_capture_keeps_preroll_and_ends_after_trailing_silence() {
        let ring = VecDeque::from(vec![0.1; SAMPLE_RATE / 4]);
        let mut capture = CapturedUtterance::new("hey sayuri".to_string(), &ring, 45);
        let silence = vec![0.0; SAMPLE_RATE / 4];
        let mut completed = None;
        for _ in 0..20 {
            completed = capture.append(&silence);
            if completed.is_some() {
                break;
            }
        }

        let completed = completed.expect("silence endpoint should finish the utterance");
        assert_eq!(completed.phrase, "hey sayuri");
        assert!(completed.samples.len() >= SAMPLE_RATE / 4);
        assert!(completed.samples.len() < SAMPLE_RATE * 3);
    }

    #[test]
    fn utterance_capture_has_a_hard_duration_limit() {
        let mut capture = CapturedUtterance::new("hey sayuri".to_string(), &VecDeque::new(), 45);
        let silence = vec![0.0; SAMPLE_RATE / 4];
        let mut completed = None;
        for _ in 0..(MAX_UTTERANCE_SAMPLES / silence.len()) {
            completed = capture.append(&silence);
            if completed.is_some() {
                break;
            }
        }

        assert_eq!(
            completed
                .expect("the capture must be bounded")
                .samples
                .len(),
            MAX_UTTERANCE_SAMPLES
        );
    }
}
