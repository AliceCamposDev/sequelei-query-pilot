use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use sequelei_desktop::{
    parse_http_host_port, send_agent_message_with_transport, validate_bearer_token_header,
    AgentChatError, AgentChatMessage, AgentStreamChunk, AgentTransport, RawSseChunk,
    SendAgentMessagePayload, DEFAULT_AGENT_MAX_RETRIES,
};

struct FlakyStreamingTransport {
    fail_first_n: u32,
    attempts: AtomicU32,
}

#[async_trait]
impl AgentTransport for FlakyStreamingTransport {
    async fn stream_chat(
        &self,
        _payload: &SendAgentMessagePayload,
        on_chunk: &mut (dyn FnMut(RawSseChunk) + Send),
    ) -> Result<(), AgentChatError> {
        let attempt = self.attempts.fetch_add(1, Ordering::SeqCst) + 1;
        if attempt <= self.fail_first_n {
            on_chunk(RawSseChunk {
                text: "select ".to_string(),
                done: false,
                model: "gemini-3.8-flash".to_string(),
                provider: "gemini".to_string(),
            });
            return Err(AgentChatError::Transport(
                "conexão SSE interrompida no meio".to_string(),
            ));
        }

        on_chunk(RawSseChunk {
            text: "```sql\nselect top 10 * ".to_string(),
            done: false,
            model: "gemini-3.8-flash".to_string(),
            provider: "gemini".to_string(),
        });
        on_chunk(RawSseChunk {
            text: "from dbo.Clientes with (nolock);\n```".to_string(),
            done: false,
            model: "gemini-3.8-flash".to_string(),
            provider: "gemini".to_string(),
        });
        on_chunk(RawSseChunk {
            text: String::new(),
            done: true,
            model: "gemini-3.8-flash".to_string(),
            provider: "gemini".to_string(),
        });
        Ok(())
    }
}

struct HttpErrorTransport {
    status: u16,
    attempts: AtomicU32,
}

#[async_trait]
impl AgentTransport for HttpErrorTransport {
    async fn stream_chat(
        &self,
        _payload: &SendAgentMessagePayload,
        _on_chunk: &mut (dyn FnMut(RawSseChunk) + Send),
    ) -> Result<(), AgentChatError> {
        self.attempts.fetch_add(1, Ordering::SeqCst);
        Err(AgentChatError::HttpStatus {
            status: self.status,
            body: "quota exceeded".to_string(),
        })
    }
}

#[tokio::test]
async fn send_agent_message_streams_chunks_and_reconnects_when_stream_drops() {
    assert_eq!(DEFAULT_AGENT_MAX_RETRIES, 1);

    let transport = FlakyStreamingTransport {
        fail_first_n: 1,
        attempts: AtomicU32::new(0),
    };
    let payload = SendAgentMessagePayload {
        request_id: Some("req-stream-1".to_string()),
        messages: vec![AgentChatMessage {
            role: "user".to_string(),
            content: "liste 10 clientes".to_string(),
        }],
        system_instruction: None,
        task: Some("sql_generation".to_string()),
        model: None,
    };

    let mut received: Vec<AgentStreamChunk> = Vec::new();
    let response = send_agent_message_with_transport(
        &transport,
        &payload,
        DEFAULT_AGENT_MAX_RETRIES,
        Duration::from_millis(5),
        |chunk| received.push(chunk),
    )
    .await
    .expect("deve reconectar e concluir stream com sucesso");

    assert_eq!(response.attempts, 2);
    assert_eq!(response.model, "gemini-3.8-flash");
    assert_eq!(response.provider, "gemini");
    assert!(response.text.contains("from dbo.Clientes with (nolock);"));
    assert!(received.iter().any(|c| c.reconnected));
    assert!(received.last().unwrap().done);
}

#[tokio::test]
async fn send_agent_message_never_retries_4xx_or_429_errors() {
    let transport = HttpErrorTransport {
        status: 429,
        attempts: AtomicU32::new(0),
    };
    let payload = SendAgentMessagePayload {
        request_id: Some("req-quota".to_string()),
        messages: vec![AgentChatMessage {
            role: "user".to_string(),
            content: "oi".to_string(),
        }],
        system_instruction: None,
        task: None,
        model: None,
    };

    let err = send_agent_message_with_transport(
        &transport,
        &payload,
        DEFAULT_AGENT_MAX_RETRIES,
        Duration::from_millis(1),
        |_| {},
    )
    .await
    .expect_err("erro 429 deve falhar imediatamente");

    assert!(matches!(err, AgentChatError::HttpStatus { status: 429, .. }));
    assert_eq!(
        transport.attempts.load(Ordering::SeqCst),
        1,
        "não deve repetir chamada em erro 429/4xx"
    );
}

#[tokio::test]
async fn send_agent_message_rejects_empty_messages() {
    let transport = FlakyStreamingTransport {
        fail_first_n: 0,
        attempts: AtomicU32::new(0),
    };
    let payload = SendAgentMessagePayload {
        request_id: None,
        messages: vec![],
        system_instruction: None,
        task: None,
        model: None,
    };

    let err = send_agent_message_with_transport(
        &transport,
        &payload,
        1,
        Duration::from_millis(1),
        |_| {},
    )
    .await
    .expect_err("deve rejeitar payload sem mensagens");

    assert!(matches!(err, AgentChatError::EmptyMessages));
}

#[test]
fn parse_http_host_port_enforces_loopback_and_rejects_crlf_and_ssrf() {
    assert!(parse_http_host_port("http://127.0.0.1:8787").is_ok());
    assert!(parse_http_host_port("http://localhost:8787").is_ok());
    assert!(parse_http_host_port("http://[::1]:8787").is_ok());

    // Hosts não-loopback bloqueados contra SSRF e vazamento de token em texto plano
    assert!(matches!(
        parse_http_host_port("http://169.254.169.254/latest/meta-data"),
        Err(AgentChatError::InvalidProxyUrl(_))
    ));
    assert!(matches!(
        parse_http_host_port("http://attacker.example.com:8787"),
        Err(AgentChatError::InvalidProxyUrl(_))
    ));

    // CRLF / caracteres de controle bloqueados em URL e token
    assert!(matches!(
        parse_http_host_port("http://127.0.0.1:8787/foo\r\nX-Evil: 1"),
        Err(AgentChatError::InvalidHeader(_))
    ));
    assert!(matches!(
        validate_bearer_token_header("tok\r\nX-Injected: yes"),
        Err(AgentChatError::InvalidHeader(_))
    ));
    assert!(matches!(
        validate_bearer_token_header("   "),
        Err(AgentChatError::MissingApiToken)
    ));
}
