//! The remote backend against a fake worker: an HTTP server in this process.
//!
//! The good answer is a real Groth16 proof of the current light-client program: a proof that the testnet backend made on
//! a GPU worker for the Sepolia to PulseChain testnet v4 route, and that the light client on PulseChain testnet v4
//! accepted (`test/hardened/fixtures/sp1-proof-sepolia-update.json`, written by `tests/backend_proof_fixture.rs`). The
//! fixture also holds the program input of the statement, so the backend runs its real native check and the real local
//! verification of `sp1-verifier`, and the refusal tests change one thing in a proof that is known to verify.
//!
//! Each test names what the backend must refuse and why that refusal protects a message delivery.

use alloy_primitives::{hex, B256};
use lc_core::wire::{decode_guest_input, ChainSelector};
use lc_testkit::synthetic::{build_update, UpdateRecipe};
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use zk_bridge_prover::error::Error;
use zk_bridge_prover::light_client::{
    guest_input_bytes, steps_with_table_versions, ChainKind, UpdateInput,
};
use zk_bridge_prover::logging::Logger;
use zk_bridge_prover::prover::{ProgramKind, ProofStatement, Prover};
use zk_bridge_prover::remote::{ProveRequestBody, ProveResponseBody, RemoteProver, RemoteSettings};

const API_KEY: &str = "test-key-0123456789";

/// A real proof: the program key, the public values, the proof bytes and the program input of the statement.
struct Fixture {
    program_key: B256,
    public_values: Vec<u8>,
    proof: Vec<u8>,
    guest_input: Vec<u8>,
}

fn fixture() -> Fixture {
    let path = format!(
        "{}/../test/hardened/fixtures/sp1-proof-sepolia-update.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"));
    let value: serde_json::Value = serde_json::from_str(&text).unwrap();
    let field = |name: &str| value[name].as_str().unwrap().to_string();
    Fixture {
        program_key: B256::from_str(&field("programVKey")).unwrap(),
        public_values: hex::decode(field("publicValues")).unwrap(),
        proof: hex::decode(field("proof")).unwrap(),
        guest_input: hex::decode(field("guestInput")).unwrap(),
    }
}

/// The statement of the real proof: a real Sepolia update (assembled from Sepolia blocks and states, with its branch of
/// `genesis_validators_root`) over the store at the head that the light client held.
fn real_input() -> UpdateInput {
    let input = decode_guest_input(&fixture().guest_input).expect("the fixture input decodes");
    let chain = match input.chain {
        ChainSelector::EthereumMainnet => ChainKind::Ethereum,
        ChainSelector::Pulsechain => ChainKind::Pulsechain,
        ChainSelector::Sepolia => ChainKind::Sepolia,
        ChainSelector::PulsechainTestnetV4 => ChainKind::PulsechainTestnetV4,
    };
    UpdateInput {
        chain,
        store: input.store,
        steps: input.steps,
    }
}

/// What the fake worker saw.
#[derive(Clone, Debug)]
struct Seen {
    method: String,
    path: String,
    authorization: Option<String>,
    user_agent: Option<String>,
    body: String,
}

/// What the fake worker answers.
#[derive(Clone)]
struct Reply {
    status: u16,
    body: String,
    delay: Duration,
}

impl Reply {
    fn ok(proof: &[u8], public_values: &[u8]) -> Self {
        let body = ProveResponseBody {
            proof: hex::encode_prefixed(proof),
            public_values: hex::encode_prefixed(public_values),
            timings: None,
        };
        Self::with(200, serde_json::to_string(&body).unwrap())
    }

    /// A good answer that carries the worker's timings.
    fn ok_with_timings(proof: &[u8], public_values: &[u8], timings: serde_json::Value) -> Self {
        let body = ProveResponseBody {
            proof: hex::encode_prefixed(proof),
            public_values: hex::encode_prefixed(public_values),
            timings: Some(timings),
        };
        Self::with(200, serde_json::to_string(&body).unwrap())
    }

    fn with(status: u16, body: impl Into<String>) -> Self {
        Self {
            status,
            body: body.into(),
            delay: Duration::ZERO,
        }
    }

    fn after(mut self, delay: Duration) -> Self {
        self.delay = delay;
        self
    }
}

struct FakeWorker {
    url: String,
    seen: Arc<Mutex<Vec<Seen>>>,
    server: Arc<tiny_http::Server>,
}

impl FakeWorker {
    /// Starts a server. `script` gets the index of the request (from 0) and answers it.
    fn start(script: impl Fn(usize) -> Reply + Send + Sync + 'static) -> Self {
        Self::start_routed(move |index, _path| script(index))
    }

    /// Starts a server. `script` gets the index of the request (from 0) and its path, and answers it.
    fn start_routed(script: impl Fn(usize, &str) -> Reply + Send + Sync + 'static) -> Self {
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
        let url = format!("http://{}", server.server_addr().to_ip().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let script = Arc::new(script);
        let (loop_server, loop_seen) = (Arc::clone(&server), Arc::clone(&seen));
        std::thread::spawn(move || {
            for mut request in loop_server.incoming_requests() {
                let header = |request: &tiny_http::Request, name: &'static str| {
                    request
                        .headers()
                        .iter()
                        .find(|header| header.field.equiv(name))
                        .map(|header| header.value.to_string())
                };
                let authorization = header(&request, "Authorization");
                let user_agent = header(&request, "User-Agent");
                let mut body = String::new();
                std::io::Read::read_to_string(request.as_reader(), &mut body).unwrap();
                let record = Seen {
                    method: request.method().as_str().to_string(),
                    path: request.url().to_string(),
                    authorization,
                    user_agent,
                    body,
                };
                let path = record.path.clone();
                let index = {
                    let mut seen = loop_seen.lock().unwrap();
                    seen.push(record);
                    seen.len() - 1
                };
                let script = Arc::clone(&script);
                std::thread::spawn(move || {
                    let reply = script(index, &path);
                    std::thread::sleep(reply.delay);
                    let response =
                        tiny_http::Response::from_string(reply.body).with_status_code(reply.status);
                    // The client may have given up on a delayed request.
                    let _ = request.respond(response);
                });
            }
        });
        Self { url, seen, server }
    }

    fn requests(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }

    fn prover(&self, attempts: u32, timeout: Duration) -> RemoteProver {
        RemoteProver::new(
            RemoteSettings {
                label: "remote".into(),
                endpoint_url: self.url.clone(),
                api_key: Some(API_KEY.into()),
                timeout,
                attempts,
                retry_delay: Duration::from_millis(20),
                cold_start_wait: Duration::from_secs(30),
                start_wait: None,
            },
            Logger::in_memory().0,
        )
    }

    /// A backend with one attempt for ordinary failures and `cold_start_wait` for a worker that is not ready. The
    /// second value gives the log lines.
    fn waiting_prover(&self, cold_start_wait: Duration) -> (RemoteProver, Arc<Mutex<Vec<String>>>) {
        let (logger, lines) = Logger::in_memory();
        let prover = RemoteProver::new(
            RemoteSettings {
                label: "remote".into(),
                endpoint_url: self.url.clone(),
                api_key: Some(API_KEY.into()),
                timeout: long(),
                attempts: 1,
                retry_delay: Duration::from_millis(20),
                cold_start_wait,
                start_wait: None,
            },
            logger,
        );
        (prover, lines)
    }
}

impl Drop for FakeWorker {
    fn drop(&mut self) {
        self.server.unblock();
    }
}

fn real_statement() -> ProofStatement {
    ProofStatement::Verified(real_input())
}

fn long() -> Duration {
    Duration::from_secs(30)
}

fn good_worker() -> (FakeWorker, Fixture) {
    let fixture = fixture();
    let reply = Reply::ok(&fixture.proof, &fixture.public_values);
    (FakeWorker::start(move |_| reply.clone()), fixture)
}

/// Claim: the real fixture proof is the proof of the statement, its program key is the key of
/// `light-client/program-keys.json`, and the input is a real Sepolia update that carries its branch of
/// `genesis_validators_root`. Without this, every accept test below would prove nothing.
#[test]
fn the_fixture_belongs_to_the_real_sepolia_update() {
    let fixture = fixture();
    let input = real_input();
    assert_eq!(input.chain, ChainKind::Sepolia);
    assert!(input
        .steps
        .iter()
        .all(|step| !step.update.genesis_validators_root_branch.is_empty()));
    let native = zk_bridge_prover::light_client::public_values(
        &zk_bridge_prover::light_client::verify_update_natively(&input).unwrap(),
    );
    assert_eq!(fixture.public_values, native);

    let keys: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(format!(
            "{}/../light-client/program-keys.json",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap(),
    )
    .unwrap();
    let current = B256::from_str(keys["light-client"]["program_key"].as_str().unwrap()).unwrap();
    assert_eq!(
        fixture.program_key, current,
        "a proof of the current program"
    );
    zk_bridge_prover::remote::verify_groth16(fixture.program_key, &native, &fixture.proof)
        .expect("the real proof verifies for the native public values");
}

/// Claim: a good answer is accepted and returned unchanged, and the request has the documented shape: a POST to
/// `/prove` with the API key as a bearer token, the program key, the statement kind and the guest input as hex.
/// Why it matters: this is the whole contract between the prover and a RunPod endpoint.
#[test]
fn a_good_proof_is_accepted() {
    let (worker, fixture) = good_worker();
    let proof = worker
        .prover(1, long())
        .prove(fixture.program_key, &real_statement())
        .expect("accepted");
    assert_eq!(proof.proof_bytes, fixture.proof);
    assert_eq!(proof.public_values, fixture.public_values);
    let requests = worker.requests();
    assert_eq!(requests.len(), 1);
    let seen = &requests[0];
    assert_eq!(
        (seen.method.as_str(), seen.path.as_str()),
        ("POST", "/prove")
    );
    assert_eq!(
        seen.authorization.as_deref(),
        Some(format!("Bearer {API_KEY}").as_str())
    );
    assert_eq!(seen.user_agent.as_deref(), Some("zk-bridge-prover"));
    let body: ProveRequestBody = serde_json::from_str(&seen.body).unwrap();
    assert_eq!(body.program_key, format!("{:#x}", fixture.program_key));
    assert_eq!(body.statement_kind, ProgramKind::LightClient);
    assert_eq!(
        body.guest_input,
        hex::encode_prefixed(guest_input_bytes(&real_input()))
    );
}

/// Claim: public values that differ from the native run in one byte are refused, and the job is not sent again.
/// Why it matters: a worker that proves another statement would move a light client to a header that the program did
/// not check. The proof may even verify; only the native comparison catches the swap.
#[test]
fn wrong_public_values_are_refused() {
    let fixture = fixture();
    let mut values = fixture.public_values.clone();
    *values.last_mut().unwrap() ^= 1;
    let reply = Reply::ok(&fixture.proof, &values);
    let worker = FakeWorker::start(move |_| reply.clone());
    let error = worker
        .prover(3, long())
        .prove(fixture.program_key, &real_statement())
        .unwrap_err();
    assert!(
        error.to_string().contains("differ from the native run"),
        "got {error}"
    );
    assert_eq!(worker.requests().len(), 1);
}

/// Claim: a proof one byte short or one byte long is refused before verification, with the lengths in the message.
#[test]
fn a_wrong_proof_length_is_refused() {
    let fixture = fixture();
    let mut longer = fixture.proof.clone();
    longer.push(0);
    for proof in [fixture.proof[..fixture.proof.len() - 1].to_vec(), longer] {
        let reply = Reply::ok(&proof, &fixture.public_values);
        let worker = FakeWorker::start(move |_| reply.clone());
        let error = worker
            .prover(1, long())
            .prove(fixture.program_key, &real_statement())
            .unwrap_err();
        let text = error.to_string();
        assert!(
            text.contains(&format!("{} bytes", proof.len())) && text.contains("356"),
            "got {text}"
        );
    }
}

/// Claim: a proof with another selector than the pinned verifier's `0x4388a21c` is refused, and the message names both.
/// Why it matters: the verifier contract rejects such a proof. The local check saves the transaction.
#[test]
fn a_wrong_selector_is_refused() {
    let fixture = fixture();
    let mut proof = fixture.proof.clone();
    proof[0] ^= 0xff;
    let reply = Reply::ok(&proof, &fixture.public_values);
    let worker = FakeWorker::start(move |_| reply.clone());
    let error = worker
        .prover(1, long())
        .prove(fixture.program_key, &real_statement())
        .unwrap_err();
    let text = error.to_string();
    assert!(
        text.contains("0xbc88a21c") && text.contains("0x4388a21c"),
        "got {text}"
    );
}

/// Claim: a proof that is good for one program key is refused when the caller asks for another key.
/// Why it matters: the contract stores one key. A proof of any other program must never reach it, and the key
/// is bound by the Groth16 verification, not by what the worker says.
#[test]
fn a_proof_for_another_program_key_is_refused() {
    let (worker, fixture) = good_worker();
    let mut other_key = fixture.program_key;
    other_key.0[31] ^= 1;
    let error = worker
        .prover(1, long())
        .prove(other_key, &real_statement())
        .unwrap_err();
    assert!(error.to_string().contains("does not verify"), "got {error}");
}

/// Claim: one flipped bit inside the Groth16 part makes the proof fail verification.
/// Why it matters: shape checks alone accept this. The local verification is what shows that the bytes are a proof.
#[test]
fn a_tampered_groth16_proof_is_refused() {
    let fixture = fixture();
    let mut proof = fixture.proof.clone();
    proof[200] ^= 1;
    let reply = Reply::ok(&proof, &fixture.public_values);
    let worker = FakeWorker::start(move |_| reply.clone());
    let error = worker
        .prover(1, long())
        .prove(fixture.program_key, &real_statement())
        .unwrap_err();
    assert!(error.to_string().contains("does not verify"), "got {error}");
}

/// Claim: when the worker says it does not hold the key (400), the refusal is final: one request, no retries.
#[test]
fn a_refusal_by_the_worker_is_not_retried() {
    for status in [400, 401, 422] {
        let worker = FakeWorker::start(move |_| {
            Reply::with(
                status,
                r#"{"error":"this worker holds no program with key 0x01"}"#,
            )
        });
        let error = worker
            .prover(4, long())
            .prove(fixture().program_key, &real_statement())
            .unwrap_err();
        assert!(error.to_string().contains("refused the job"), "got {error}");
        assert_eq!(worker.requests().len(), 1, "status {status}");
    }
}

/// Claim: a statement that the program rejects never leaves the machine.
/// Why it matters: a rejected input has no proof. Sending it would cost a cold start and a GPU run for nothing.
#[test]
fn a_statement_the_program_rejects_is_not_sent() {
    let (worker, fixture) = good_worker();
    let chain = ChainKind::Pulsechain;
    let built = build_update(
        chain.spec(),
        UpdateRecipe {
            store_slot: 8_300,
            finalized_slot: 8_400,
            attested_slot: 8_500,
            signature_slot: 8_501,
            participants: 341,
            include_next_committee: true,
            store_knows_next_committee: true,
        },
    );
    let statement = ProofStatement::Verified(UpdateInput {
        chain,
        store: built.store,
        steps: steps_with_table_versions(chain, vec![built.update]),
    });
    let error = worker
        .prover(1, long())
        .prove(fixture.program_key, &statement)
        .unwrap_err();
    assert!(
        matches!(error, Error::VerificationRefused(_)),
        "got {error}"
    );
    assert!(worker.requests().is_empty());
}

/// Claim: a request that outlives the timeout is sent again, and the second answer is accepted.
/// Why it matters: a cold RunPod worker can take minutes. The client must not give up on the first silence.
#[test]
fn a_timeout_is_retried() {
    let fixture = fixture();
    let good = Reply::ok(&fixture.proof, &fixture.public_values);
    let worker = FakeWorker::start(move |index| {
        if index == 0 {
            return good.clone().after(Duration::from_millis(1500));
        }
        good.clone()
    });
    let proof = worker
        .prover(2, Duration::from_millis(300))
        .prove(fixture.program_key, &real_statement())
        .expect("the second attempt is accepted");
    assert_eq!(proof.proof_bytes, fixture.proof);
    assert_eq!(worker.requests().len(), 2);
}

/// Claim: cold-start answers are retried until the worker is ready: a 503, a 502 and the "no workers available"
/// answer, then success.
#[test]
fn cold_start_answers_are_retried() {
    let fixture = fixture();
    let good = Reply::ok(&fixture.proof, &fixture.public_values);
    let worker = FakeWorker::start(move |index| match index {
        0 => Reply::with(503, r#"{"error":"the worker is still starting"}"#),
        1 => Reply::with(502, "Bad Gateway"),
        2 => Reply::with(400, r#"{"error":"no workers available"}"#),
        _ => good.clone(),
    });
    worker
        .prover(4, long())
        .prove(fixture.program_key, &real_statement())
        .expect("the fourth attempt is accepted");
    assert_eq!(worker.requests().len(), 4);
}

/// Claim: when every attempt fails with an error that is not a cold start (here a 500), the backend stops after exactly the configured attempts, says how many it made
/// and why the last one failed, and never prints the API key.
#[test]
fn the_attempts_run_out() {
    let worker = FakeWorker::start(|_| Reply::with(500, r#"{"error":"the proof failed"}"#));
    let error = worker
        .prover(3, long())
        .prove(fixture().program_key, &real_statement())
        .unwrap_err();
    let text = error.to_string();
    assert!(
        text.contains("after 3 attempts") && text.contains("the proof failed"),
        "got {text}"
    );
    assert!(!text.contains(API_KEY));
    assert_eq!(worker.requests().len(), 3);
}

/// Claim: an answer with status 200 that is not a proof is refused, and so is hex that is not hex.
#[test]
fn a_malformed_success_is_refused() {
    let worker = FakeWorker::start(|_| Reply::with(200, "<html>hello</html>"));
    let error = worker
        .prover(1, long())
        .prove(fixture().program_key, &real_statement())
        .unwrap_err();
    assert!(matches!(error, Error::Malformed(_)), "got {error}");
    let worker =
        FakeWorker::start(|_| Reply::with(200, r#"{"proof":"0xzz","publicValues":"0x00"}"#));
    let error = worker
        .prover(1, long())
        .prove(fixture().program_key, &real_statement())
        .unwrap_err();
    assert!(matches!(error, Error::Malformed(_)), "got {error}");
}

/// Claim: the backend and the real worker request handling work together over a socket, with a stub in place of the
/// GPU client that returns the real proof.
/// Why it matters: it catches a mismatch between the two ends of the JSON contract, which separate unit tests miss.
#[test]
fn the_backend_and_the_worker_agree_over_http() {
    use zk_bridge_prover::prover::{GuestJob, Proof};
    use zk_bridge_prover::worker::{serve, GuestProver, Worker};

    struct ProofFromFixture(Fixture);
    impl GuestProver for ProofFromFixture {
        fn holds(&self, program_key: B256) -> Option<ProgramKind> {
            (program_key == self.0.program_key).then_some(ProgramKind::LightClient)
        }
        fn prove_guest(
            &self,
            _program_key: B256,
            job: &GuestJob,
        ) -> zk_bridge_prover::error::Result<Proof> {
            Ok(Proof {
                public_values: job.expected_values.clone(),
                proof_bytes: self.0.proof.clone(),
            })
        }
    }

    let fixture = fixture();
    let program_key = fixture.program_key;
    let worker = Arc::new(Worker::new(Logger::in_memory().0));
    worker.set_ready(Box::new(ProofFromFixture(fixture)));
    let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
    let url = format!("http://{}", server.server_addr().to_ip().unwrap());
    let serving = Arc::clone(&server);
    let handle = std::thread::spawn(move || serve(worker, &serving));

    let backend = RemoteProver::new(
        RemoteSettings {
            label: "remote".into(),
            endpoint_url: url.clone(),
            api_key: Some(API_KEY.into()),
            timeout: long(),
            attempts: 1,
            retry_delay: Duration::ZERO,
            cold_start_wait: Duration::ZERO,
            start_wait: None,
        },
        Logger::in_memory().0,
    );
    let proof = backend
        .prove(program_key, &real_statement())
        .expect("accepted");
    assert_eq!(proof.proof_bytes.len(), 356);
    // The health route answers on the same server.
    let ping = ureq::get(format!("{url}/ping")).call().unwrap();
    assert_eq!(ping.status().as_u16(), 200);
    // A key that the worker does not hold is refused by the worker and the backend reports it.
    let mut other = program_key;
    other.0[0] ^= 1;
    let error = backend.prove(other, &real_statement()).unwrap_err();
    assert!(
        error.to_string().contains("holds no program"),
        "got {error}"
    );

    server.unblock();
    handle.join().unwrap();
}

/// The answer of the RunPod load balancer when no worker became ready within its own wait (seen on 2026-10-31 after
/// about 5 minutes, while the hosts pulled the 20 GB image).
const RUNPOD_COLD: &str =
    r#"{"status":400,"title":"Bad Request","detail":"timed out waiting for worker"}"#;

/// Any request body: these tests drive the transport only, so they need no statement that the program accepts.
const BODY: &str = r#"{"programKey":"0x01","statementKind":"lightClient","guestInput":"0x"}"#;

fn transport_answer() -> Reply {
    Reply::ok(&[0xaa; 4], &[0xbb; 2])
}

/// Claim: a cold worker is awaited. The RunPod 400 "timed out waiting for worker", the worker's 503 and a 204 are
/// "not ready yet": the backend waits and sends the job again, and accepts the answer once the worker is up. These
/// waits do not spend the attempts for ordinary failures (here 1). Each wait writes one log line without the key.
/// Why it matters: on 2026-10-31 a cold endpoint answered this 400 after about 5 minutes and the prover gave up at
/// once, while the worker became ready minutes later.
#[test]
fn a_cold_worker_is_awaited_until_it_is_ready() {
    let good = transport_answer();
    let worker = FakeWorker::start(move |index| match index {
        0 | 1 => Reply::with(400, RUNPOD_COLD),
        2 => Reply::with(503, r#"{"error":"the worker is still starting"}"#),
        3 => Reply::with(204, ""),
        _ => good.clone(),
    });
    let (prover, lines) = worker.waiting_prover(Duration::from_secs(30));
    let answer = prover
        .request_proof(BODY)
        .expect("the answer after the cold start");
    assert_eq!(answer.proof, "0xaaaaaaaa");
    assert_eq!(worker.requests().len(), 5);
    let lines = lines.lock().unwrap().clone();
    let waits: Vec<&String> = lines
        .iter()
        .filter(|line| line.contains("remote_worker_not_ready"))
        .collect();
    assert_eq!(waits.len(), 4, "{lines:?}");
    assert!(
        waits[0].contains("timed out waiting for worker"),
        "{}",
        waits[0]
    );
    assert!(lines.iter().all(|line| !line.contains(API_KEY)));
}

/// Claim: when the worker is still not ready at the end of the configured wait, the backend stops with a message
/// that says it waited, names the setting and gives the last answer. It never prints the key.
/// Why it matters: the backend's job limit must hold, and the operator must see why the proof failed.
#[test]
fn a_cold_start_beyond_the_limit_fails_clearly() {
    let worker = FakeWorker::start(|_| Reply::with(400, RUNPOD_COLD));
    let (prover, _lines) = worker.waiting_prover(Duration::from_millis(400));
    let started = std::time::Instant::now();
    let error = prover.request_proof(BODY).unwrap_err();
    let elapsed = started.elapsed();
    let text = error.to_string();
    assert!(
        text.contains("not ready")
            && text.contains("remote_cold_start_wait_seconds")
            && text.contains("timed out waiting for worker"),
        "got {text}"
    );
    assert!(!text.contains(API_KEY));
    assert!(worker.requests().len() > 1, "it waited and sent again");
    assert!(
        elapsed < Duration::from_secs(5),
        "it stopped near the limit: {elapsed:?}"
    );
}

/// Claim: every other 400 stops at once, also after a cold start answer: a refusal by the worker, another RunPod
/// detail, and a worker error that only mentions the cold start text in its own field.
/// Why it matters: a rejected input is never retried, and a paid proof is never run twice.
#[test]
fn another_400_is_not_retried() {
    let worker = FakeWorker::start(|index| match index {
        0 => Reply::with(400, RUNPOD_COLD),
        _ => Reply::with(
            400,
            r#"{"error":"this worker holds no program with key 0x01"}"#,
        ),
    });
    let (prover, _lines) = worker.waiting_prover(Duration::from_secs(30));
    let error = prover.request_proof(BODY).unwrap_err();
    assert!(error.to_string().contains("refused the job"), "got {error}");
    assert_eq!(worker.requests().len(), 2);

    for body in [
        r#"{"status":400,"title":"Bad Request","detail":"invalid request body"}"#,
        r#"{"error":"the request is not valid: timed out waiting for worker"}"#,
        "Bad Request",
    ] {
        let worker = FakeWorker::start(move |_| Reply::with(400, body));
        let (prover, _lines) = worker.waiting_prover(Duration::from_secs(30));
        let error = prover.request_proof(BODY).unwrap_err();
        assert!(
            error.to_string().contains("refused the job"),
            "{body}: got {error}"
        );
        assert_eq!(worker.requests().len(), 1, "{body}");
    }
}

fn worker_timings_json() -> serde_json::Value {
    serde_json::json!({
        "queueMs": 3, "nativeMs": 400, "proveMs": 41000, "verifyMs": 20, "totalMs": 41500,
        "gpu": "NVIDIA L40S", "cpuModel": "AMD EPYC 9354", "cpuCount": 32
    })
}

/// Claim: the cold-start answers are counted, the wait for the worker covers every pause before the request that was
/// accepted, and the accepted request is timed apart. The worker's timings come back with the answer.
/// Why it matters: this is the data that separates "waiting for a GPU" from "proving".
#[test]
fn waits_and_the_accepted_request_are_timed_apart() {
    let good = Reply::ok_with_timings(&[0xaa; 4], &[0xbb; 2], worker_timings_json())
        .after(Duration::from_millis(150));
    let worker = FakeWorker::start(move |index| match index {
        0 | 1 => Reply::with(400, RUNPOD_COLD),
        _ => good.clone(),
    });
    let (prover, _lines) = worker.waiting_prover(Duration::from_secs(30));
    let (answer, timings) = prover.request_proof_timed(BODY).expect("accepted");
    assert_eq!(answer.proof, "0xaaaaaaaa");
    assert_eq!(timings.not_ready_count, 2);
    assert_eq!(timings.retry_count, 0);
    // The pauses are 20 ms and 40 ms (the retry delay doubles).
    assert!(timings.wait_worker_ms >= 60, "{timings:?}");
    assert!(timings.wait_worker_ms < 5_000, "{timings:?}");
    assert!(timings.remote_ms >= 150, "{timings:?}");
    let worker_side = timings.worker.expect("the worker's timings");
    assert_eq!(worker_side.prove_ms, 41_000);
    assert_eq!(worker_side.gpu.as_deref(), Some("NVIDIA L40S"));
    assert_eq!(worker_side.cpu_count, Some(32));
}

/// Claim: a worker without the `timings` field still works. The result has no worker timings, and the step lines say
/// that the worker sent none.
/// Why it matters: the GPU image is rebuilt later than the producer. Both orders must work.
#[test]
fn a_worker_without_timings_still_works() {
    let good = transport_answer();
    let worker = FakeWorker::start(move |_| good.clone());
    let (prover, lines) = worker.waiting_prover(Duration::from_secs(30));
    let (_, timings) = prover.request_proof_timed(BODY).expect("accepted");
    assert_eq!(timings.not_ready_count, 0);
    assert!(timings.worker.is_none());
    let prover_timings = zk_bridge_prover::timing::ProverTimings {
        native_ms: 7,
        verify_ms: 2,
        remote: Some(timings),
    };
    prover.log_steps(&prover_timings);
    let lines = lines.lock().unwrap().clone();
    assert!(
        lines
            .iter()
            .any(|line| line.contains("event=prove_step step=worker worker_timings=none")),
        "{lines:?}"
    );
}

/// Claim: a `timings` value that does not fit is ignored: the proof still comes back.
/// Why it matters: the timings are for the logs. A worker bug there must never cost a proof.
#[test]
fn timings_that_do_not_fit_are_ignored() {
    for timings in [
        serde_json::json!("fast"),
        serde_json::json!({"totalMs": "x"}),
    ] {
        let good = Reply::ok_with_timings(&[0xaa; 4], &[0xbb; 2], timings);
        let worker = FakeWorker::start(move |_| good.clone());
        let (prover, _lines) = worker.waiting_prover(Duration::from_secs(30));
        let (answer, timings) = prover.request_proof_timed(BODY).expect("accepted");
        assert_eq!(answer.proof, "0xaaaaaaaa");
        assert!(timings.worker.is_none());
    }
}

/// Claim: an ordinary failure that is retried is counted apart from the not-ready answers, and its time is part of the
/// wait for the worker, not of the accepted request.
#[test]
fn a_retry_is_counted_and_waited_for() {
    let good = transport_answer();
    let worker = FakeWorker::start(move |index| match index {
        0 => Reply::with(500, r#"{"error":"the GPU ran out of memory"}"#),
        _ => good.clone(),
    });
    let prover = worker.prover(2, long());
    let (_, timings) = prover.request_proof_timed(BODY).expect("accepted");
    assert_eq!((timings.retry_count, timings.not_ready_count), (1, 0));
    assert!(timings.wait_worker_ms >= 20, "{timings:?}");
}

/// Claim: the step lines show the worker's numbers and hardware with the documented keys, and no line holds the API key
/// or a URL.
#[test]
fn the_step_lines_name_the_worker_and_hold_no_secret() {
    let good = Reply::ok_with_timings(&[0xaa; 4], &[0xbb; 2], worker_timings_json());
    let worker = FakeWorker::start(move |_| good.clone());
    let (prover, lines) = worker.waiting_prover(Duration::from_secs(30));
    let (_, remote) = prover.request_proof_timed(BODY).expect("accepted");
    prover.log_steps(&zk_bridge_prover::timing::ProverTimings {
        native_ms: 7,
        verify_ms: 2,
        remote: Some(remote),
    });
    let lines = lines.lock().unwrap().clone();
    let all = lines.join("\n");
    for expected in [
        "step=prover_native elapsed_ms=7",
        "step=wait_worker elapsed_ms=",
        "not_ready_count=0",
        "step=remote elapsed_ms=",
        "step=verify elapsed_ms=2",
        "worker_timings=reported",
        "worker_prove_ms=41000",
        "worker_gpu=\"NVIDIA L40S\"",
        "worker_cpu_count=32",
    ] {
        assert!(all.contains(expected), "{expected} missing in {all}");
    }
    assert!(
        !all.contains(API_KEY) && !all.contains("http://") && !all.contains("https://"),
        "{all}"
    );
}

/// A URL where nothing listens: a port that was bound and let go.
fn closed_url() -> String {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    format!("http://{address}")
}

/// The settings of one endpoint for the failover tests: short pauses, one attempt per endpoint unless changed.
fn endpoint(label: &str, url: &str, api_key: Option<&str>, ready_wait: Duration) -> RemoteSettings {
    RemoteSettings {
        label: label.into(),
        endpoint_url: url.into(),
        api_key: api_key.map(str::to_string),
        timeout: Duration::from_secs(5),
        attempts: 1,
        retry_delay: Duration::from_millis(20),
        cold_start_wait: ready_wait,
        start_wait: None,
    }
}

/// A dedicated worker without a key, then a serverless endpoint with one. The second value gives the log lines.
fn two_endpoints(
    dedicated_url: &str,
    serverless_url: &str,
) -> (RemoteProver, Arc<Mutex<Vec<String>>>) {
    let (logger, lines) = Logger::in_memory();
    let prover = RemoteProver::with_endpoints(
        vec![
            endpoint("dedicated", dedicated_url, None, Duration::from_millis(300)),
            endpoint(
                "serverless",
                serverless_url,
                Some(API_KEY),
                Duration::from_secs(30),
            ),
        ],
        logger,
    );
    (prover, lines)
}

/// Asserts that no log line names an address of an endpoint or the key.
fn assert_no_address(lines: &Arc<Mutex<Vec<String>>>, addresses: &[&str]) {
    for line in lines.lock().unwrap().iter() {
        assert!(!line.contains(API_KEY), "{line}");
        for address in addresses {
            let host = address.trim_start_matches("http://");
            assert!(!line.contains(host), "{line}");
        }
    }
}

/// Claim: when the dedicated worker is unreachable, the job goes to the serverless endpoint, which gives the proof.
/// The timings name the serverless endpoint and one failover. The failover line names both endpoints by position and
/// label, never by address, and never shows the key.
/// Why it matters: a dedicated worker that is down (restarted, out of capacity) must not stop the delivery.
#[test]
fn an_unreachable_dedicated_worker_falls_over_to_serverless() {
    let serverless = FakeWorker::start(|_| transport_answer());
    let dedicated_url = closed_url();
    let (prover, lines) = two_endpoints(&dedicated_url, &serverless.url);
    let (answer, timings) = prover
        .request_proof_timed(BODY)
        .expect("serverless answers");
    assert_eq!(answer.proof, "0xaaaaaaaa");
    assert_eq!(timings.endpoint, "serverless");
    assert_eq!(timings.failover_count, 1);
    assert_eq!(serverless.requests().len(), 1);
    assert_eq!(
        serverless.requests()[0].authorization.as_deref(),
        Some(format!("Bearer {API_KEY}").as_str())
    );
    let all = lines.lock().unwrap().join("\n");
    let failover = lines
        .lock()
        .unwrap()
        .iter()
        .find(|line| line.contains("event=remote_endpoint_failover"))
        .cloned()
        .expect("a failover line");
    for part in [
        "endpoint_index=1",
        "endpoint=dedicated",
        "next_endpoint_index=2",
        "next_endpoint=serverless",
    ] {
        assert!(failover.contains(part), "{part} in {failover}");
    }
    assert!(!all.contains("remote_job_refused"), "{all}");
    assert_no_address(&lines, &[&dedicated_url, &serverless.url]);
}

/// Claim: a dedicated worker that stays not ready past its own short wait is left for the serverless endpoint. The
/// short wait holds: the job does not sit out the serverless endpoint's long wait on the dedicated worker.
#[test]
fn a_dedicated_worker_not_ready_past_its_wait_falls_over() {
    let dedicated =
        FakeWorker::start(|_| Reply::with(503, r#"{"error":"the worker is still starting"}"#));
    let serverless = FakeWorker::start(|_| transport_answer());
    let (prover, lines) = two_endpoints(&dedicated.url, &serverless.url);
    let started = std::time::Instant::now();
    let (_, timings) = prover
        .request_proof_timed(BODY)
        .expect("serverless answers");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "{:?}",
        started.elapsed()
    );
    assert!(!dedicated.requests().is_empty());
    assert_eq!(serverless.requests().len(), 1);
    assert_eq!(timings.endpoint, "serverless");
    assert_eq!(timings.failover_count, 1);
    assert!(timings.not_ready_count >= 1);
    let all = lines.lock().unwrap().join("\n");
    assert!(
        all.contains("event=remote_worker_not_ready") && all.contains("endpoint=dedicated"),
        "{all}"
    );
    assert!(all.contains("not ready after"), "{all}");
    assert_no_address(&lines, &[&dedicated.url, &serverless.url]);
}

/// Claim: when the dedicated worker refuses the job (a 400 that rejects the input, a 422), the job fails at once and
/// the serverless endpoint is never asked.
/// Why it matters: the same input fails the same way everywhere. Sending it on would pay for a cold start and a GPU
/// run that cannot give a proof.
#[test]
fn a_refusal_of_the_job_does_not_fall_over() {
    for (status, body) in [
        (
            400,
            r#"{"error":"this worker holds no program with key 0x01"}"#,
        ),
        (
            422,
            r#"{"error":"the program rejects the input: too few signers"}"#,
        ),
    ] {
        let dedicated = FakeWorker::start(move |_| Reply::with(status, body));
        let serverless = FakeWorker::start(|_| transport_answer());
        let (prover, lines) = two_endpoints(&dedicated.url, &serverless.url);
        let error = prover.request_proof(BODY).unwrap_err();
        assert!(
            error.to_string().contains("refused the job"),
            "{status}: {error}"
        );
        assert_eq!(dedicated.requests().len(), 1, "{status}");
        assert!(serverless.requests().is_empty(), "{status}");
        let all = lines.lock().unwrap().join("\n");
        assert!(
            all.contains("event=remote_job_refused") && all.contains("endpoint=dedicated"),
            "{all}"
        );
        assert!(!all.contains("remote_endpoint_failover"), "{all}");
    }
}

/// Claim: a 200 that is not a proof ends the job at the endpoint that sent it; the serverless endpoint is not asked.
#[test]
fn a_malformed_answer_does_not_fall_over() {
    let dedicated = FakeWorker::start(|_| Reply::with(200, "<html>hello</html>"));
    let serverless = FakeWorker::start(|_| transport_answer());
    let (prover, _lines) = two_endpoints(&dedicated.url, &serverless.url);
    let error = prover.request_proof(BODY).unwrap_err();
    assert!(matches!(error, Error::Malformed(_)), "{error}");
    assert!(serverless.requests().is_empty());
}

/// Claim: when the dedicated worker gives the proof, the serverless endpoint is never called. The dedicated worker
/// gets no `Authorization` header, because it has no key.
/// Why it matters: cost. The serverless endpoint is a fallback, and it bills each worker that starts.
#[test]
fn a_proof_from_the_dedicated_worker_never_reaches_serverless() {
    let dedicated = FakeWorker::start(|_| transport_answer());
    let serverless = FakeWorker::start(|_| transport_answer());
    let (prover, _lines) = two_endpoints(&dedicated.url, &serverless.url);
    let (_, timings) = prover.request_proof_timed(BODY).expect("dedicated answers");
    assert_eq!(timings.endpoint, "dedicated");
    assert_eq!(timings.failover_count, 0);
    assert_eq!(dedicated.requests().len(), 1);
    assert_eq!(dedicated.requests()[0].authorization, None);
    assert!(serverless.requests().is_empty());
}

/// Claim: an endpoint that turns the request away itself (401, 403: a key it does not take; 404: a wrong path) is
/// left for the next one after one request.
#[test]
fn an_endpoint_that_turns_the_request_away_falls_over() {
    for status in [401, 403, 404] {
        let dedicated = FakeWorker::start(move |_| Reply::with(status, "Unauthorized"));
        let serverless = FakeWorker::start(|_| transport_answer());
        let (prover, _lines) = two_endpoints(&dedicated.url, &serverless.url);
        let (_, timings) = prover
            .request_proof_timed(BODY)
            .expect("serverless answers");
        assert_eq!(timings.endpoint, "serverless", "{status}");
        assert_eq!(dedicated.requests().len(), 1, "{status}");
    }
}

/// Claim: a dedicated worker that fails with a server error is retried up to its own attempts, then left for the next
/// endpoint. The retries add up in the timings.
#[test]
fn server_errors_use_the_endpoint_attempts_then_fall_over() {
    let dedicated = FakeWorker::start(|_| Reply::with(500, r#"{"error":"the proof failed"}"#));
    let serverless = FakeWorker::start(|_| transport_answer());
    let mut first = endpoint("dedicated", &dedicated.url, None, Duration::ZERO);
    first.attempts = 2;
    let second = endpoint("serverless", &serverless.url, Some(API_KEY), Duration::ZERO);
    let prover = RemoteProver::with_endpoints(vec![first, second], Logger::in_memory().0);
    let (_, timings) = prover
        .request_proof_timed(BODY)
        .expect("serverless answers");
    assert_eq!(dedicated.requests().len(), 2);
    assert_eq!(timings.retry_count, 1);
    assert_eq!(timings.failover_count, 1);
}

/// Claim: when every endpoint fails, the error names each one by position and label with its last reason, and holds
/// no address and no key.
#[test]
fn every_endpoint_down_fails_clearly() {
    let dedicated_url = closed_url();
    let serverless = FakeWorker::start(|_| Reply::with(400, RUNPOD_COLD));
    let (logger, lines) = Logger::in_memory();
    let prover = RemoteProver::with_endpoints(
        vec![
            endpoint("dedicated", &dedicated_url, None, Duration::ZERO),
            endpoint(
                "serverless",
                &serverless.url,
                Some(API_KEY),
                Duration::from_millis(200),
            ),
        ],
        logger,
    );
    let text = prover.request_proof(BODY).unwrap_err().to_string();
    assert!(
        text.contains("no remote endpoint gave a proof (2 tried)"),
        "{text}"
    );
    assert!(
        text.contains("endpoint 1 (dedicated): ") && text.contains("no answer"),
        "{text}"
    );
    assert!(
        text.contains("endpoint 2 (serverless): ") && text.contains("timed out waiting for worker"),
        "{text}"
    );
    let dedicated_host = dedicated_url.trim_start_matches("http://");
    let serverless_host = serverless.url.trim_start_matches("http://");
    assert!(
        !text.contains(dedicated_host) && !text.contains(serverless_host),
        "{text}"
    );
    assert!(!text.contains(API_KEY));
    assert!(lines
        .lock()
        .unwrap()
        .iter()
        .any(|line| line.contains("event=remote_endpoints_exhausted")));
    assert_no_address(&lines, &[&dedicated_url, &serverless.url]);
}

/// Claim: a proof from the dedicated worker that fails the local checks fails the job. The serverless endpoint is not
/// asked to prove it again, and an error line names the endpoint that sent the bad proof.
/// Why it matters: a bad proof points at a broken or hostile worker. Proving again elsewhere would hide it.
#[test]
fn a_bad_proof_is_an_error_and_is_not_proved_again() {
    let chain = ChainKind::Pulsechain;
    let built = build_update(
        chain.spec(),
        UpdateRecipe {
            store_slot: 8_300,
            finalized_slot: 8_400,
            attested_slot: 8_500,
            signature_slot: 8_501,
            participants: 400,
            include_next_committee: true,
            store_knows_next_committee: true,
        },
    );
    let statement = ProofStatement::Verified(UpdateInput {
        chain,
        store: built.store,
        steps: steps_with_table_versions(chain, vec![built.update]),
    });
    let dedicated = FakeWorker::start(|_| transport_answer());
    let serverless = FakeWorker::start(|_| transport_answer());
    let (prover, lines) = two_endpoints(&dedicated.url, &serverless.url);
    let error = prover
        .prove(B256::repeat_byte(0x11), &statement)
        .unwrap_err();
    assert!(
        error.to_string().contains("differ from the native run"),
        "{error}"
    );
    assert_eq!(dedicated.requests().len(), 1);
    assert!(serverless.requests().is_empty());
    let refused = lines
        .lock()
        .unwrap()
        .iter()
        .find(|line| line.contains("event=remote_proof_refused"))
        .cloned()
        .expect("an error line");
    assert!(
        refused.contains("endpoint=dedicated") && refused.contains("level=error"),
        "{refused}"
    );
}

// GPU tiers: an endpoint with a start wait gets the job only once its `GET /ping` answers 200
// (`docs/gpu-prover.md`, "Endpoint list"). The waits here are short; the rules are the ones of 30 s in production.

/// The pause between two rounds of pings in these tests.
const PING_INTERVAL: Duration = Duration::from_millis(20);

/// A GPU tier: `/ping` answers 200 once `ready` says so, else `not_ready` (204 while a worker starts, 503 for a
/// worker that is refused). `/prove` answers `prove`.
fn tier(
    ready: impl Fn() -> bool + Send + Sync + 'static,
    not_ready: u16,
    prove: Reply,
) -> FakeWorker {
    FakeWorker::start_routed(move |_, path| {
        if path == "/ping" {
            if ready() {
                Reply::with(200, r#"{"status":"ready"}"#)
            } else {
                Reply::with(not_ready, "")
            }
        } else {
            prove.clone()
        }
    })
}

/// A tier that is ready `after` its start (never with `None`) and proves at once.
fn tier_ready_after(after: Option<Duration>) -> FakeWorker {
    let born = std::time::Instant::now();
    tier(
        move || after.is_some_and(|after| born.elapsed() >= after),
        204,
        transport_answer(),
    )
}

/// The settings of one tier: a key, one attempt, the start wait and the ready wait given.
fn tier_settings(
    label: &str,
    url: &str,
    start_wait: Option<Duration>,
    ready_wait: Duration,
) -> RemoteSettings {
    RemoteSettings {
        start_wait,
        ..endpoint(label, url, Some(API_KEY), ready_wait)
    }
}

/// A backend over tiers, with the short ping interval. The second value gives the log lines.
fn tiers(settings: Vec<RemoteSettings>) -> (RemoteProver, Arc<Mutex<Vec<String>>>) {
    let (logger, lines) = Logger::in_memory();
    let prover = RemoteProver::with_endpoints(settings, logger).with_ping_interval(PING_INTERVAL);
    (prover, lines)
}

fn paths(worker: &FakeWorker, path: &str) -> usize {
    worker
        .requests()
        .iter()
        .filter(|seen| seen.path == path)
        .count()
}

fn log_line(lines: &Arc<Mutex<Vec<String>>>, event: &str) -> Option<String> {
    lines
        .lock()
        .unwrap()
        .iter()
        .find(|line| {
            line.contains(&format!("event={event} ")) || line.ends_with(&format!("event={event}"))
        })
        .cloned()
}

/// Claim: a tier that is ready at once gets the job at once. The next tier is never asked. The ping carries the key of
/// the endpoint, like `/prove`. The choice is logged and the timings name the tier.
/// Why it matters: in the usual case the warm-up has started the cheap worker; the job must not wait for anything.
#[test]
fn a_tier_that_is_ready_at_once_gets_the_job() {
    let cheap = tier_ready_after(Some(Duration::ZERO));
    let dear = tier_ready_after(Some(Duration::ZERO));
    let (prover, lines) = tiers(vec![
        tier_settings(
            "gpu-24gb",
            &cheap.url,
            Some(Duration::from_millis(300)),
            Duration::from_secs(5),
        ),
        tier_settings("gpu-48gb", &dear.url, None, Duration::from_secs(5)),
    ]);
    let (answer, timings) = prover
        .request_proof_timed(BODY)
        .expect("the cheap tier answers");
    assert_eq!(answer.proof, "0xaaaaaaaa");
    assert_eq!(timings.endpoint, "gpu-24gb");
    assert_eq!(timings.failover_count, 0);
    assert!(timings.start_wait_ms < 300, "{}", timings.start_wait_ms);
    let seen = cheap.requests();
    assert_eq!(
        seen.iter()
            .map(|seen| seen.path.as_str())
            .collect::<Vec<_>>(),
        ["/ping", "/prove"]
    );
    assert_eq!(seen[0].method, "GET");
    assert_eq!(
        seen[0].authorization.as_deref(),
        Some(format!("Bearer {API_KEY}").as_str())
    );
    assert!(dear.requests().is_empty());
    let chosen = log_line(&lines, "remote_tier_chosen").expect("a choice line");
    assert!(
        chosen.contains("endpoint_index=1") && chosen.contains("endpoint=gpu-24gb"),
        "{chosen}"
    );
    assert!(log_line(&lines, "remote_tier_escalate").is_none());
    assert_no_address(&lines, &[&cheap.url, &dear.url]);
}

/// Claim: a tier that is not ready after its start wait brings in the next tier. The next tier is ready, so it gets the
/// job; the first tier never gets it. The escalation is logged with both tiers and the time waited.
/// Why it matters: the owner accepts 30 s of waiting for a cheap GPU, not the full cold start.
#[test]
fn a_tier_not_ready_in_its_start_wait_hands_the_job_to_the_next() {
    let cheap = tier_ready_after(None);
    let dear = tier_ready_after(Some(Duration::ZERO));
    let start_wait = Duration::from_millis(200);
    let (prover, lines) = tiers(vec![
        tier_settings(
            "gpu-24gb",
            &cheap.url,
            Some(start_wait),
            Duration::from_secs(5),
        ),
        tier_settings(
            "gpu-32gb",
            &dear.url,
            Some(start_wait),
            Duration::from_secs(5),
        ),
    ]);
    let started = std::time::Instant::now();
    let (_, timings) = prover
        .request_proof_timed(BODY)
        .expect("the next tier answers");
    assert!(started.elapsed() >= start_wait, "{:?}", started.elapsed());
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(timings.endpoint, "gpu-32gb");
    assert_eq!(timings.failover_count, 0);
    assert!(timings.start_wait_ms >= 200, "{}", timings.start_wait_ms);
    assert!(paths(&cheap, "/ping") >= 2);
    assert_eq!(paths(&cheap, "/prove"), 0);
    assert_eq!(paths(&dear, "/prove"), 1);
    let escalate = log_line(&lines, "remote_tier_escalate").expect("an escalation line");
    for part in [
        "from_endpoint_index=1",
        "from_endpoint=gpu-24gb",
        "to_endpoint_index=2",
        "to_endpoint=gpu-32gb",
        "waited_seconds=0",
    ] {
        assert!(escalate.contains(part), "{part} in {escalate}");
    }
    let chosen = log_line(&lines, "remote_tier_chosen").expect("a choice line");
    assert!(chosen.contains("endpoint=gpu-32gb"), "{chosen}");
    assert_no_address(&lines, &[&cheap.url, &dear.url]);
}

/// Claim: when both tiers become ready in the same round of pings, the earlier tier gets the job.
/// Why it matters: the earlier tier is the cheaper one.
#[test]
fn when_both_tiers_are_ready_the_earlier_one_wins() {
    let ready = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let dear_pings = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let cheap = {
        let ready = Arc::clone(&ready);
        tier(
            move || ready.load(std::sync::atomic::Ordering::SeqCst),
            204,
            transport_answer(),
        )
    };
    // The dear tier makes both tiers ready after its second ping, between two rounds: in the next round both are.
    let dear = {
        let (ready, pings) = (Arc::clone(&ready), Arc::clone(&dear_pings));
        tier(
            move || {
                let now_ready = ready.load(std::sync::atomic::Ordering::SeqCst);
                if pings.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1 >= 2 {
                    ready.store(true, std::sync::atomic::Ordering::SeqCst);
                }
                now_ready
            },
            204,
            transport_answer(),
        )
    };
    let (prover, lines) = tiers(vec![
        tier_settings(
            "gpu-24gb",
            &cheap.url,
            Some(Duration::from_millis(100)),
            Duration::from_secs(5),
        ),
        tier_settings(
            "gpu-32gb",
            &dear.url,
            Some(Duration::from_millis(100)),
            Duration::from_secs(5),
        ),
    ]);
    let (_, timings) = prover.request_proof_timed(BODY).expect("a tier answers");
    assert_eq!(timings.endpoint, "gpu-24gb");
    assert_eq!(paths(&cheap, "/prove"), 1);
    assert_eq!(paths(&dear, "/prove"), 0);
    assert!(log_line(&lines, "remote_tier_escalate").is_some());
}

/// Claim: after the escalation the first tier is still pinged. When it becomes ready before the next tier, it gets
/// the job, and the next tier never gets it.
/// Why it matters: the started cheap worker is not thrown away; it may still win the race.
#[test]
fn the_first_tier_still_wins_when_it_is_ready_first_after_the_escalation() {
    let cheap = tier_ready_after(Some(Duration::from_millis(400)));
    let dear = tier_ready_after(None);
    let (prover, lines) = tiers(vec![
        tier_settings(
            "gpu-24gb",
            &cheap.url,
            Some(Duration::from_millis(150)),
            Duration::from_secs(5),
        ),
        tier_settings(
            "gpu-32gb",
            &dear.url,
            Some(Duration::from_millis(150)),
            Duration::from_secs(5),
        ),
    ]);
    let (_, timings) = prover
        .request_proof_timed(BODY)
        .expect("the cheap tier answers");
    assert_eq!(timings.endpoint, "gpu-24gb");
    assert!(timings.start_wait_ms >= 400, "{}", timings.start_wait_ms);
    assert_eq!(paths(&cheap, "/prove"), 1);
    assert!(paths(&dear, "/ping") >= 1);
    assert_eq!(paths(&dear, "/prove"), 0);
    assert!(log_line(&lines, "remote_tier_escalate").is_some());
}

/// Claim: the escalation goes on down the list: each tier brings in the next after its own start wait. The job goes
/// to the third tier when it is the only one that becomes ready.
#[test]
fn the_escalation_goes_down_the_whole_list() {
    let first = tier_ready_after(None);
    let second = tier_ready_after(None);
    let third = tier_ready_after(Some(Duration::ZERO));
    let wait = Some(Duration::from_millis(100));
    let (prover, lines) = tiers(vec![
        tier_settings("gpu-24gb", &first.url, wait, Duration::from_secs(5)),
        tier_settings("gpu-32gb", &second.url, wait, Duration::from_secs(5)),
        tier_settings("gpu-48gb", &third.url, None, Duration::from_secs(5)),
    ]);
    let started = std::time::Instant::now();
    let (_, timings) = prover
        .request_proof_timed(BODY)
        .expect("the third tier answers");
    assert!(
        started.elapsed() >= Duration::from_millis(200),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(timings.endpoint, "gpu-48gb");
    assert_eq!(timings.failover_count, 0);
    assert_eq!(paths(&first, "/prove") + paths(&second, "/prove"), 0);
    assert_eq!(paths(&third, "/prove"), 1);
    let escalations: Vec<String> = lines
        .lock()
        .unwrap()
        .iter()
        .filter(|line| line.contains("event=remote_tier_escalate"))
        .cloned()
        .collect();
    assert_eq!(escalations.len(), 2, "{escalations:?}");
    assert!(
        escalations[1].contains("from_endpoint=gpu-32gb")
            && escalations[1].contains("to_endpoint=gpu-48gb")
    );
}

/// Claim: when no tier becomes ready within its ready wait, the job fails with one line per tier, and no tier ever got
/// the job. A 503 of `/ping` (a refused or broken worker) counts as not ready, like a 204. The last tier may have a
/// start wait too.
#[test]
fn tiers_that_never_start_fail_clearly() {
    let cheap = tier(|| false, 503, transport_answer());
    let dear = tier(|| false, 204, transport_answer());
    let (prover, lines) = tiers(vec![
        tier_settings(
            "gpu-24gb",
            &cheap.url,
            Some(Duration::from_millis(100)),
            Duration::from_millis(300),
        ),
        tier_settings(
            "gpu-32gb",
            &dear.url,
            Some(Duration::from_millis(100)),
            Duration::from_millis(300),
        ),
    ]);
    let started = std::time::Instant::now();
    let text = prover.request_proof(BODY).unwrap_err().to_string();
    assert!(
        started.elapsed() >= Duration::from_millis(400),
        "{:?}",
        started.elapsed()
    );
    assert!(
        text.contains("no remote endpoint gave a proof (2 tried)"),
        "{text}"
    );
    assert!(
        text.contains("endpoint 1 (gpu-24gb): ") && text.contains("status 503"),
        "{text}"
    );
    assert!(
        text.contains("endpoint 2 (gpu-32gb): ") && text.contains("status 204"),
        "{text}"
    );
    assert!(text.matches("not ready after").count() == 2, "{text}");
    assert!(
        text.find("endpoint 1").unwrap() < text.find("endpoint 2").unwrap(),
        "{text}"
    );
    assert_eq!(paths(&cheap, "/prove") + paths(&dear, "/prove"), 0);
    assert!(log_line(&lines, "remote_endpoints_exhausted").is_some());
    assert!(!text.contains(API_KEY));
    assert_no_address(&lines, &[&cheap.url, &dear.url]);
}

/// Claim: a single tier with a start wait that never starts fails with its own reason, like a single endpoint.
#[test]
fn a_single_tier_that_never_starts_fails_with_its_reason() {
    let only = tier(|| false, 204, transport_answer());
    let (prover, _lines) = tiers(vec![tier_settings(
        "gpu-24gb",
        &only.url,
        Some(Duration::from_millis(50)),
        Duration::from_millis(150),
    )]);
    let text = prover.request_proof(BODY).unwrap_err().to_string();
    assert!(
        text.contains("the remote worker was not ready after") && !text.contains("tried"),
        "{text}"
    );
    assert_eq!(paths(&only, "/prove"), 0);
}

/// Claim: a tier that turns the ping away (a key it does not take) is given up at once, and the next tier joins at
/// once, without waiting for the start wait.
#[test]
fn a_tier_that_turns_the_ping_away_is_left_at_once() {
    let refusing = tier(|| false, 401, transport_answer());
    let dear = tier_ready_after(Some(Duration::ZERO));
    let (prover, lines) = tiers(vec![
        tier_settings(
            "gpu-24gb",
            &refusing.url,
            Some(Duration::from_secs(20)),
            Duration::from_secs(30),
        ),
        tier_settings("gpu-32gb", &dear.url, None, Duration::from_secs(5)),
    ]);
    let started = std::time::Instant::now();
    let (_, timings) = prover
        .request_proof_timed(BODY)
        .expect("the next tier answers");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(timings.endpoint, "gpu-32gb");
    assert_eq!(timings.failover_count, 1);
    assert_eq!(paths(&refusing, "/ping"), 1);
    let failover = log_line(&lines, "remote_endpoint_failover").expect("a failover line");
    assert!(
        failover.contains("endpoint=gpu-24gb") && failover.contains("next_endpoint=gpu-32gb"),
        "{failover}"
    );
}

/// Claim: when the chosen tier then fails in a way another endpoint can help (a server error past its attempts), the
/// job goes to a tier that is not given up yet, here the first tier that became ready meanwhile. One job is never on
/// two tiers at once: each tier got `/prove` once, one after the other.
#[test]
fn a_chosen_tier_that_fails_hands_the_job_on() {
    let cheap = tier_ready_after(Some(Duration::from_millis(300)));
    let dear = tier(
        || true,
        204,
        Reply::with(500, r#"{"error":"the proof failed"}"#),
    );
    let (prover, lines) = tiers(vec![
        tier_settings(
            "gpu-24gb",
            &cheap.url,
            Some(Duration::from_millis(100)),
            Duration::from_secs(5),
        ),
        tier_settings(
            "gpu-32gb",
            &dear.url,
            Some(Duration::from_millis(100)),
            Duration::from_secs(5),
        ),
    ]);
    let (_, timings) = prover
        .request_proof_timed(BODY)
        .expect("the cheap tier answers");
    assert_eq!(timings.endpoint, "gpu-24gb");
    assert_eq!(timings.failover_count, 1);
    assert_eq!(paths(&dear, "/prove"), 1);
    assert_eq!(paths(&cheap, "/prove"), 1);
    let failover = log_line(&lines, "remote_endpoint_failover").expect("a failover line");
    assert!(
        failover.contains("endpoint_index=2") && failover.contains("next_endpoint_index=1"),
        "{failover}"
    );
}

/// Claim: endpoints without a start wait are never pinged: the job goes straight to `/prove`, as before, and the
/// timings carry no start wait.
#[test]
fn endpoints_without_a_start_wait_are_not_pinged() {
    let dedicated = FakeWorker::start(|_| Reply::with(500, r#"{"error":"the proof failed"}"#));
    let serverless = FakeWorker::start(|_| transport_answer());
    let (prover, lines) = tiers(vec![
        endpoint("dedicated", &dedicated.url, None, Duration::ZERO),
        endpoint("serverless", &serverless.url, Some(API_KEY), Duration::ZERO),
    ]);
    let (_, timings) = prover
        .request_proof_timed(BODY)
        .expect("serverless answers");
    assert_eq!(timings.endpoint, "serverless");
    assert_eq!(timings.failover_count, 1);
    assert_eq!(timings.start_wait_ms, 0);
    assert_eq!(paths(&dedicated, "/ping") + paths(&serverless, "/ping"), 0);
    assert_eq!(paths(&dedicated, "/prove"), 1);
    assert_eq!(paths(&serverless, "/prove"), 1);
    assert!(log_line(&lines, "remote_tier_chosen").is_none());
}

/// Claim: a tier is pinged only after the tier before it has waited its start wait. The first tier answers 200 inside
/// its wait, so the second and third tiers are never pinged and the escalation line is never written.
/// Why it matters: a ping wakes the RunPod worker of its tier. A tier that is not reached must stay asleep.
#[test]
fn a_tier_is_not_pinged_before_it_is_escalated_to() {
    let first = tier_ready_after(Some(Duration::from_millis(300)));
    let second = tier_ready_after(None);
    let third = tier_ready_after(None);
    let wait = Some(Duration::from_secs(5));
    let (prover, lines) = tiers(vec![
        tier_settings("gpu-24gb", &first.url, wait, Duration::from_secs(10)),
        tier_settings("gpu-32gb", &second.url, wait, Duration::from_secs(10)),
        tier_settings("gpu-48gb", &third.url, wait, Duration::from_secs(10)),
    ]);
    let (_, timings) = prover
        .request_proof_timed(BODY)
        .expect("the first tier answers");
    assert_eq!(timings.endpoint, "gpu-24gb");
    assert_eq!(paths(&second, "/ping"), 0);
    assert_eq!(paths(&third, "/ping"), 0);
    assert!(log_line(&lines, "remote_tier_escalate").is_none());
    let pinged = log_line(&lines, "remote_tier_pinged").expect("a line for the first ping");
    assert!(pinged.contains("level=info"), "{pinged}");
    assert!(pinged.contains("endpoint=gpu-24gb"), "{pinged}");
    assert_eq!(
        lines
            .lock()
            .unwrap()
            .iter()
            .filter(|line| line.contains("event=remote_tier_pinged"))
            .count(),
        1
    );
}

/// Claim: once a tier is chosen, no tier is pinged while the job runs on it. The waiting tier is pinged in the round
/// that chooses the second tier, and never again while the chosen tier proves.
/// Why it matters: a tier that loses the race must not be woken for a job another worker proves.
#[test]
fn no_tier_is_pinged_while_the_chosen_tier_proves() {
    let waiting = tier(|| false, 204, transport_answer());
    let waiting_seen = Arc::clone(&waiting.seen);
    let pings_when_proving: Arc<Mutex<Option<usize>>> = Arc::new(Mutex::new(None));
    let snapshot = Arc::clone(&pings_when_proving);
    let winner = FakeWorker::start_routed(move |_, path| {
        if path == "/ping" {
            return Reply::with(200, r#"{"status":"ready"}"#);
        }
        let pings = waiting_seen
            .lock()
            .unwrap()
            .iter()
            .filter(|seen| seen.path == "/ping")
            .count();
        *snapshot.lock().unwrap() = Some(pings);
        transport_answer().after(Duration::from_millis(600))
    });
    let wait = Some(Duration::from_millis(100));
    let (prover, lines) = tiers(vec![
        tier_settings("gpu-24gb", &waiting.url, wait, Duration::from_secs(10)),
        tier_settings("gpu-32gb", &winner.url, wait, Duration::from_secs(10)),
    ]);
    let (_, timings) = prover
        .request_proof_timed(BODY)
        .expect("the second tier answers");
    assert_eq!(timings.endpoint, "gpu-32gb");
    let at_proving = pings_when_proving
        .lock()
        .unwrap()
        .expect("the chosen tier got the job");
    assert!(at_proving >= 1, "{at_proving}");
    assert_eq!(paths(&waiting, "/ping"), at_proving);
    let chosen = log_line(&lines, "remote_tier_chosen").expect("a choice line");
    assert!(chosen.contains("endpoint=gpu-32gb"), "{chosen}");
}
