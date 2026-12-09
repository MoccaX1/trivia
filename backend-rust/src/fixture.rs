// The local fixture owns one independent Match per socket.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use jiff::Timestamp;
use serde_json::{Value, json};
use socketioxide::{
    SocketIo,
    extract::{AckSender, Data, SocketRef},
};
use tokio::task::JoinHandle;

const MATCH: &str = "fixture-match";
const HOST: &str = "00000000-0000-4000-8000-000000000001";
const PLAYER: &str = "00000000-0000-4000-8000-000000000002";
// Mirror the TypeScript demo pack. The gateway replay compares every question.
struct Question {
    text: &'static str,
    choices: [&'static str; 4],
    correct: usize,
}

const QUESTIONS: [Question; 10] = [
    Question {
        text: "What is the capital of Vietnam?",
        choices: ["Hanoi", "Da Nang", "Hue", "Ho Chi Minh City"],
        correct: 0,
    },
    Question {
        text: "Which planet is known as the Red Planet?",
        choices: ["Venus", "Mars", "Jupiter", "Mercury"],
        correct: 1,
    },
    Question {
        text: "What is the chemical symbol for gold?",
        choices: ["Ag", "Fe", "Au", "Cu"],
        correct: 2,
    },
    Question {
        text: "How many sides does a hexagon have?",
        choices: ["Five", "Seven", "Eight", "Six"],
        correct: 3,
    },
    Question {
        text: "Which ocean is the largest?",
        choices: ["Pacific", "Atlantic", "Indian", "Arctic"],
        correct: 0,
    },
    Question {
        text: "Which organ pumps blood around the human body?",
        choices: ["Liver", "Heart", "Lung", "Kidney"],
        correct: 1,
    },
    Question {
        text: "Who wrote Pride and Prejudice?",
        choices: [
            "Mary Shelley",
            "George Eliot",
            "Jane Austen",
            "Virginia Woolf",
        ],
        correct: 2,
    },
    Question {
        text: "At standard atmospheric pressure, water freezes at what Celsius temperature?",
        choices: ["100", "10", "-10", "0"],
        correct: 3,
    },
    Question {
        text: "Which language runs natively in a web browser?",
        choices: ["JavaScript", "SQL", "Bash", "Rust"],
        correct: 0,
    },
    Question {
        text: "How many minutes are there in two hours?",
        choices: ["60", "120", "90", "180"],
        correct: 1,
    },
];
const ANSWER_MS: i64 = 10_000;
const REVEAL_MS: i64 = 5_000;

#[derive(Clone, Copy)]
enum Command {
    Join,
    Answer,
}

struct Submission {
    choice: String,
    attempts: u32,
    elapsed: i64,
}

enum Phase {
    Waiting,
    Open { at: i64, own: Option<Submission> },
    Reveal { deadline: i64 },
    Finished,
}

type Publication = (&'static str, Value);

struct Reply {
    ack: Value,
    publications: Vec<Publication>,
    started: bool,
}

struct Fixture<Clock> {
    now: Clock,
    version: u32,
    question_index: usize,
    total_units: i64,
    phase: Phase,
    receipts: HashMap<String, Value>,
}

impl<Clock: Fn() -> i64> Fixture<Clock> {
    fn new(now: Clock) -> Self {
        Self {
            now,
            version: 1,
            question_index: 0,
            total_units: 0,
            phase: Phase::Waiting,
            receipts: HashMap::new(),
        }
    }

    fn handle(&mut self, command: Command, value: &Value) -> Reply {
        let command_id = value.get("commandId").and_then(Value::as_str);
        let payload = value.get("payload").and_then(Value::as_object);
        let keys: &[&str] = match command {
            Command::Join => &["matchId"],
            Command::Answer => &["matchId", "questionId", "choiceId"],
        };
        let mut reply = Reply {
            ack: json!({ "commandId": command_id, "status": "error",
                "error": { "code": "INVALID_REQUEST" } }),
            publications: vec![],
            started: false,
        };
        let Some((id, payload)) = command_id.zip(payload).filter(|(id, payload)| {
            !id.trim().is_empty()
                && value.as_object().is_some_and(|fields| fields.len() == 2)
                && payload.len() == keys.len()
                && keys.iter().all(|key| {
                    payload
                        .get(*key)
                        .and_then(Value::as_str)
                        .is_some_and(|field| !field.trim().is_empty())
                })
        }) else {
            return reply;
        };
        let match_id = payload["matchId"].as_str().unwrap();
        if match_id != MATCH {
            reply.ack = json!({ "commandId": id, "status": "rejected", "matchId": match_id,
                "error": { "code": "MATCH_NOT_FOUND" } });
            return reply;
        }
        if let Some(previous) = self.receipts.get(id) {
            reply.ack = previous.clone();
            return reply;
        }

        let now = (self.now)();
        let rejection = match (command, &mut self.phase) {
            (Command::Join, Phase::Waiting) => {
                self.version += 1;
                reply
                    .publications
                    .push(("LobbySnapshot", lobby(self.version)));
                reply.started = true;
                None
            }
            (Command::Answer, Phase::Open { at, own }) => {
                let choice = payload["choiceId"].as_str().unwrap();
                if payload["questionId"] != question_id(self.question_index) {
                    Some("QUESTION_NOT_CURRENT")
                } else if !(0..QUESTIONS[self.question_index].choices.len())
                    .any(|index| choice == choice_id(self.question_index, index))
                {
                    Some("INVALID_CHOICE")
                } else if now < *at {
                    Some("INVALID_TIMING")
                } else if now >= *at + ANSWER_MS {
                    Some("ANSWER_WINDOW_CLOSED")
                } else if own
                    .as_ref()
                    .is_some_and(|previous| previous.choice == choice)
                {
                    None
                } else if own.as_ref().is_some_and(|previous| previous.attempts == 3) {
                    Some("MAX_ATTEMPTS_EXCEEDED")
                } else {
                    *own = Some(Submission {
                        choice: choice.to_owned(),
                        attempts: own.as_ref().map_or(1, |previous| previous.attempts + 1),
                        elapsed: now - *at,
                    });
                    self.version += 1;
                    reply.publications.push((
                        "MatchSnapshot",
                        opened(
                            self.version,
                            self.question_index,
                            self.total_units,
                            *at,
                            now,
                            own.as_ref(),
                        ),
                    ));
                    None
                }
            }
            (Command::Answer, Phase::Finished) => Some("MATCH_FINISHED"),
            _ => Some("INVALID_MATCH_PHASE"),
        };
        reply.ack = match rejection {
            Some(code) => json!({ "commandId": id, "status": "rejected", "matchId": MATCH,
                "version": self.version, "error": { "code": code } }),
            None => json!({ "commandId": id, "status": "accepted", "matchId": MATCH,
                "version": self.version }),
        };
        self.receipts.insert(id.to_owned(), reply.ack.clone());
        // The server-owned Host starts after admitting the known participant.
        if reply.started {
            reply.publications.push(self.open(now));
        }
        reply
    }

    fn open(&mut self, now: i64) -> Publication {
        self.version += 1;
        self.phase = Phase::Open { at: now, own: None };
        (
            "MatchSnapshot",
            opened(
                self.version,
                self.question_index,
                self.total_units,
                now,
                now,
                None,
            ),
        )
    }

    fn deadline(&self) -> Option<i64> {
        match self.phase {
            Phase::Open { at, .. } => Some(at + ANSWER_MS),
            Phase::Reveal { deadline } => Some(deadline),
            Phase::Waiting | Phase::Finished => None,
        }
    }

    fn advance(&mut self) -> Option<Publication> {
        let now = (self.now)();
        if now < self.deadline()? {
            return None;
        }
        if let Phase::Open { own, .. } = &mut self.phase {
            let own = own.take();
            return Some(self.reveal(now, own.as_ref()));
        }
        if self.question_index + 1 < QUESTIONS.len() {
            self.question_index += 1;
            return Some(self.open(now));
        }
        self.version += 1;
        self.phase = Phase::Finished;
        Some((
            "MatchSnapshot",
            json!({
                "matchId": MATCH, "version": self.version, "phase": "FINISHED",
                "state": { "participants": scores(self.total_units) },
            }),
        ))
    }

    fn reveal(&mut self, now: i64, own: Option<&Submission>) -> Publication {
        let correct_id = choice_id(self.question_index, QUESTIONS[self.question_index].correct);
        let award = own.map_or(0, |answer| {
            if answer.choice == correct_id {
                30_000_000 / i64::from(answer.attempts) + (ANSWER_MS - answer.elapsed) * 3_000
            } else {
                0
            }
        });
        let mut result = json!({
            "correct": own.is_some_and(|answer| answer.choice == correct_id),
            "attemptCount": own.map_or(0, |answer| answer.attempts),
            "questionScore": { "scoreUnits": award.to_string() },
        });
        if let Some(answer) = own {
            result["selectedChoiceId"] = json!(answer.choice);
            result["finalAnsweredMs"] = json!(answer.elapsed);
        }
        let mut question = question(self.question_index);
        question["correctChoiceId"] = json!(correct_id);
        self.total_units += award;
        self.version += 1;
        let deadline = now + REVEAL_MS;
        self.phase = Phase::Reveal { deadline };
        (
            "MatchSnapshot",
            json!({
                "matchId": MATCH, "version": self.version, "phase": "REVEAL",
                "state": { "questionNumber": self.question_index + 1, "questionCount": QUESTIONS.len(),
                    "question": question, "revealEndsAt": timestamp(deadline),
                    "participants": scores(self.total_units), "ownResult": result },
            }),
        )
    }
}

fn timestamp(ms: i64) -> String {
    Timestamp::from_millisecond(ms)
        .expect("fixture timestamp")
        .strftime("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

fn players() -> [Value; 2] {
    [
        json!({ "playerId": HOST, "displayName": "Fixture Host" }),
        json!({ "playerId": PLAYER, "displayName": "Fixture Player" }),
    ]
}

fn lobby(version: u32) -> Value {
    json!({
        "matchId": MATCH, "version": version, "phase": "WAITING",
        "state": { "hostPlayerId": HOST, "participants": players(),
            "rules": { "questionCount": QUESTIONS.len(), "answerWindowMs": ANSWER_MS,
                "revealDurationMs": REVEAL_MS, "allowAnswerChanges": true,
                "maxAttempts": 3, "earlyClose": false } },
    })
}

fn question_id(index: usize) -> String {
    format!("demo-q{}", index + 1)
}

fn choice_id(question: usize, choice: usize) -> String {
    format!("{}-c{}", question_id(question), choice + 1)
}

fn question(index: usize) -> Value {
    let Question { text, choices, .. } = &QUESTIONS[index];
    let choices = choices
        .iter()
        .enumerate()
        .map(|(choice, text)| json!({ "choiceId": choice_id(index, choice), "text": text }))
        .collect::<Vec<_>>();
    json!({ "questionId": question_id(index), "text": text, "choices": choices })
}

fn scores(total_units: i64) -> [Value; 2] {
    let [mut host, mut player] = players();
    host["score"] = json!({ "scoreUnits": "0" });
    host["rank"] = json!(if total_units > 0 { 2 } else { 1 });
    player["score"] = json!({ "scoreUnits": total_units.to_string() });
    player["rank"] = json!(1);
    [host, player]
}

fn opened(
    version: u32,
    index: usize,
    total_units: i64,
    at: i64,
    now: i64,
    own: Option<&Submission>,
) -> Value {
    let mut state = json!({
        "questionNumber": index + 1, "questionCount": QUESTIONS.len(), "question": question(index),
        "deadlineAt": timestamp(at + ANSWER_MS), "remainingMs": (at + ANSWER_MS - now).clamp(0, ANSWER_MS),
        "participants": scores(total_units),
    });
    if let Some(answer) = own {
        state["ownSubmission"] = json!({ "choiceId": answer.choice, "attemptCount": answer.attempts,
            "finalAnsweredMs": answer.elapsed });
    }
    json!({ "matchId": MATCH, "version": version, "phase": "QUESTION_OPEN", "state": state })
}

fn publish(socket: &SocketRef, (event, snapshot): Publication) {
    if let Err(error) = socket.emit(event, &snapshot) {
        eprintln!("Fixture snapshot failed: {error}");
    }
}

fn wall_clock() -> impl Fn() -> i64 + Send + 'static {
    let epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time")
        .as_millis() as i64;
    let start = Instant::now();
    move || epoch + start.elapsed().as_millis() as i64
}

pub fn install(io: &SocketIo) {
    io.ns("/fixture", |socket: SocketRef| async move {
        let state = Arc::new(Mutex::new((
            Fixture::new(wall_clock()),
            None::<JoinHandle<()>>,
        )));
        let on_disconnect = Arc::clone(&state);
        socket.on_disconnect(move || async move {
            if let Some(timer) = on_disconnect.lock().unwrap().1.take() {
                timer.abort();
            }
        });
        for (event, command) in [
            ("JoinMatch", Command::Join),
            ("SubmitAnswer", Command::Answer),
        ] {
            let state = Arc::clone(&state);
            socket.on(
                event,
                move |socket: SocketRef, Data(value): Data<Value>, ack: AckSender| async move {
                    let mut locked = state.lock().unwrap();
                    let reply = locked.0.handle(command, &value);
                    if let Err(error) = ack.send(&reply.ack) {
                        eprintln!("Fixture acknowledgement failed: {error}");
                    }
                    for publication in reply.publications {
                        publish(&socket, publication);
                    }
                    if reply.started {
                        let timer_state = Arc::clone(&state);
                        locked.1 = Some(tokio::spawn(async move {
                            loop {
                                let remaining = {
                                    let locked = timer_state.lock().unwrap();
                                    let Some(deadline) = locked.0.deadline() else {
                                        return;
                                    };
                                    (deadline - (locked.0.now)()).max(0) as u64
                                };
                                tokio::time::sleep(Duration::from_millis(remaining)).await;
                                let mut locked = timer_state.lock().unwrap();
                                if let Some(publication) = locked.0.advance() {
                                    publish(&socket, publication);
                                }
                            }
                        }));
                    }
                },
            );
        }
    });
}

#[cfg(test)]
mod tests {
    use std::{cell::Cell, fs};

    use super::*;

    #[test]
    #[ignore = "requires a transcript generated by the TypeScript Socket.IO gateway"]
    fn replay_typescript_gateway() {
        let path = std::env::var("TRIVIA_PARITY_TRANSCRIPT").expect("set transcript path");
        let scenarios: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        for scenario in scenarios.as_array().unwrap() {
            let time = Cell::new(0);
            let mut fixture = Fixture::new(|| time.get());
            for step in scenario["transcript"].as_array().unwrap() {
                time.set(step["at"].as_i64().unwrap());
                let events = match step["event"].as_str().unwrap() {
                    "tick" => fixture.advance().into_iter().collect(),
                    name => {
                        let command = match name {
                            "JoinMatch" => Command::Join,
                            "SubmitAnswer" => Command::Answer,
                            _ => panic!("unknown replay command"),
                        };
                        let reply = fixture.handle(command, &step["value"]);
                        assert_eq!(reply.ack, step["ack"], "{} {step}", scenario["name"]);
                        reply.publications
                    }
                };
                assert_eq!(json!(events), step["events"], "{} {step}", scenario["name"]);
            }
        }
    }

    #[test]
    fn timer_cannot_reveal_early_or_resolve_twice() {
        let time = Cell::new(1000);
        let mut fixture = Fixture::new(|| time.get());
        fixture.handle(
            Command::Join,
            &json!({
                "commandId": "join", "payload": { "matchId": MATCH }
            }),
        );
        time.set(10_999);
        assert!(fixture.advance().is_none());
        time.set(11_020);
        let (_, snapshot) = fixture.advance().unwrap();
        assert_eq!(
            snapshot["state"]["revealEndsAt"],
            "1970-01-01T00:00:16.020Z"
        );
        assert_eq!(
            snapshot["state"]["ownResult"],
            json!({
                "correct": false, "questionScore": { "scoreUnits": "0" }, "attemptCount": 0,
            })
        );
        time.set(16_019);
        assert!(fixture.advance().is_none());
        time.set(16_030);
        let (_, next) = fixture.advance().unwrap();
        assert_eq!(next["state"]["questionNumber"], 2);
        assert_eq!(next["state"]["deadlineAt"], "1970-01-01T00:00:26.030Z");
        assert!(next["state"].get("ownSubmission").is_none());
        assert!(fixture.advance().is_none());
    }
}
