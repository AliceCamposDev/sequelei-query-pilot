use std::env;
use std::time::Duration;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

pub const DEFAULT_AGENT_PROXY_URL: &str = "http://127.0.0.1:8787";
/// Camada única de retry (máximo 1 retry em falha transitória de transporte/timeout).
pub const DEFAULT_AGENT_MAX_RETRIES: u32 = 1;
pub const DEFAULT_AGENT_TIMEOUT_MS: u64 = 60_000;
const MAX_HTTP_LINE_BYTES: usize = 1_048_576; // 1 MiB
const MAX_HTTP_CHUNK_BYTES: usize = 4 * 1_048_576; // 4 MiB
const MAX_ERROR_BODY_BYTES: usize = 64 * 1024; // 64 KiB
const MAX_HTTP_HEADERS: usize = 128;

#[derive(Debug, Error)]
pub enum AgentChatError {
    #[error("mensagens não podem estar vazias ao chamar o agente de IA")]
    EmptyMessages,

    #[error("AGENT_PROXY_API_TOKEN não configurado no ambiente (.env) do backend")]
    MissingApiToken,

    #[error("URL do agent-proxy inválida: {0}")]
    InvalidProxyUrl(String),

    #[error("valor inválido de cabeçalho ou caminho HTTP: {0}")]
    InvalidHeader(String),

    #[error("falha de conexão/stream com o agent-proxy: {0}")]
    Transport(String),

    #[error("agent-proxy retornou status HTTP {status}: {body}")]
    HttpStatus { status: u16, body: String },

    #[error("tempo limite excedido ao aguardar resposta do agente de IA")]
    Timeout,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentChatMessage {
    pub role: String,
    pub content: String,
}

/// Payload IPC aceito do frontend. `proxy_url` e `api_token` foram removidos por segurança:
/// o backend lê destino e credenciais exclusivamente de sua configuração/ambiente.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendAgentMessagePayload {
    pub request_id: Option<String>,
    pub messages: Vec<AgentChatMessage>,
    pub system_instruction: Option<String>,
    pub task: Option<String>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStreamChunk {
    pub request_id: String,
    pub delta: String,
    pub done: bool,
    pub model: String,
    pub provider: String,
    pub reconnected: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendAgentMessageResponse {
    pub request_id: String,
    pub text: String,
    pub model: String,
    pub provider: String,
    pub attempts: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawSseChunk {
    pub text: String,
    pub done: bool,
    pub model: String,
    pub provider: String,
}

#[async_trait]
pub trait AgentTransport: Send + Sync {
    async fn stream_chat(
        &self,
        payload: &SendAgentMessagePayload,
        on_chunk: &mut (dyn FnMut(RawSseChunk) + Send),
    ) -> Result<(), AgentChatError>;
}

/// Envia uma mensagem ao agente via `AgentTransport`, emitindo chunks em streaming e
/// reconectando no máximo `max_retries` vez em falhas transitórias de transporte/timeout.
/// Nunca faz retry em erros HTTP (4xx / 429 / cota / autenticação) ou de configuração.
pub async fn send_agent_message_with_transport<T, F>(
    transport: &T,
    payload: &SendAgentMessagePayload,
    max_retries: u32,
    retry_delay: Duration,
    mut on_event: F,
) -> Result<SendAgentMessageResponse, AgentChatError>
where
    T: AgentTransport,
    F: FnMut(AgentStreamChunk) + Send,
{
    if payload.messages.is_empty()
        || payload
            .messages
            .iter()
            .all(|msg| msg.content.trim().is_empty())
    {
        return Err(AgentChatError::EmptyMessages);
    }

    let request_id = payload
        .request_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("agent-req-1")
        .to_string();

    let effective_max_retries = max_retries.min(DEFAULT_AGENT_MAX_RETRIES);
    let mut last_error: Option<AgentChatError> = None;

    for attempt in 1..=(effective_max_retries + 1) {
        let reconnected = attempt > 1;
        let mut full_text = String::new();
        let mut last_model = String::new();
        let mut last_provider = String::new();
        let mut finished = false;

        let mut handle_chunk = |raw: RawSseChunk| {
            if !raw.model.is_empty() {
                last_model = raw.model.clone();
            }
            if !raw.provider.is_empty() {
                last_provider = raw.provider.clone();
            }
            if !raw.text.is_empty() {
                full_text.push_str(&raw.text);
            }
            if raw.done {
                finished = true;
            }
            on_event(AgentStreamChunk {
                request_id: request_id.clone(),
                delta: raw.text,
                done: raw.done,
                model: last_model.clone(),
                provider: last_provider.clone(),
                reconnected,
            });
        };

        match transport.stream_chat(payload, &mut handle_chunk).await {
            Ok(()) if finished || !full_text.is_empty() => {
                if !finished {
                    on_event(AgentStreamChunk {
                        request_id: request_id.clone(),
                        delta: String::new(),
                        done: true,
                        model: last_model.clone(),
                        provider: last_provider.clone(),
                        reconnected,
                    });
                }
                return Ok(SendAgentMessageResponse {
                    request_id,
                    text: full_text,
                    model: last_model,
                    provider: last_provider,
                    attempts: attempt,
                });
            }
            Ok(()) => {
                last_error = Some(AgentChatError::Transport(
                    "stream encerrado prematuramente sem conteúdo".to_string(),
                ));
            }
            Err(err) => {
                let retryable = matches!(err, AgentChatError::Transport(_) | AgentChatError::Timeout);
                last_error = Some(err);
                if !retryable {
                    break;
                }
            }
        }

        if attempt <= effective_max_retries && !retry_delay.is_zero() {
            tokio::time::sleep(retry_delay).await;
        }
    }

    Err(last_error.unwrap_or_else(|| {
        AgentChatError::Transport("falha desconhecida ao comunicar com o agent-proxy".to_string())
    }))
}

/// Transporte HTTP/1.1 + SSE sobre `tokio::net::TcpStream` para o `apps/agent-proxy` local.
pub struct HttpAgentProxyTransport {
    pub timeout: Duration,
    pub proxy_url_override: Option<String>,
    pub api_token_override: Option<String>,
}

impl Default for HttpAgentProxyTransport {
    fn default() -> Self {
        Self {
            timeout: Duration::from_millis(DEFAULT_AGENT_TIMEOUT_MS),
            proxy_url_override: None,
            api_token_override: None,
        }
    }
}

fn is_loopback_host(host: &str) -> bool {
    let normalized = host.trim().to_ascii_lowercase();
    normalized == "127.0.0.1"
        || normalized == "localhost"
        || normalized == "::1"
        || normalized == "[::1]"
}

fn reject_control_chars(label: &str, value: &str) -> Result<(), AgentChatError> {
    if value.chars().any(|c| c.is_control() || c == '\r' || c == '\n') {
        return Err(AgentChatError::InvalidHeader(format!(
            "{label} contém caracteres de controle proibidos"
        )));
    }
    Ok(())
}

/// Valida e extrai `(host, port, path_prefix)` para o proxy HTTP local.
/// Bloqueia hosts não-loopback (proteção contra SSRF e envio de token em texto plano)
/// e rejeita caracteres de controle/CRLF em URLs e caminhos.
pub fn parse_http_host_port(base_url: &str) -> Result<(String, u16, String), AgentChatError> {
    reject_control_chars("URL do proxy", base_url)?;
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.chars().any(char::is_whitespace) {
        return Err(AgentChatError::InvalidProxyUrl(
            "URL do proxy não pode conter espaços".to_string(),
        ));
    }

    let rest = trimmed.strip_prefix("http://").ok_or_else(|| {
        AgentChatError::InvalidProxyUrl(format!(
            "esperado http:// em loopback para o proxy local, recebido: {trimmed}"
        ))
    })?;

    let (authority, path_prefix) = match rest.find('/') {
        Some(idx) => (&rest[..idx], rest[idx..].to_string()),
        None => (rest, String::new()),
    };

    if authority.contains('@') {
        return Err(AgentChatError::InvalidProxyUrl(
            "credenciais embutidas na URL do proxy não são permitidas".to_string(),
        ));
    }

    let (host, port) = if let Some(bracket_rest) = authority.strip_prefix('[') {
        let end_bracket = bracket_rest
            .find(']')
            .ok_or_else(|| AgentChatError::InvalidProxyUrl(trimmed.to_string()))?;
        let ipv6_host = format!("[{}]", &bracket_rest[..end_bracket]);
        let after = &bracket_rest[end_bracket + 1..];
        if after.is_empty() {
            (ipv6_host, 80)
        } else if let Some(port_str) = after.strip_prefix(':') {
            let parsed_port = port_str
                .parse::<u16>()
                .map_err(|_| AgentChatError::InvalidProxyUrl(trimmed.to_string()))?;
            (ipv6_host, parsed_port)
        } else {
            return Err(AgentChatError::InvalidProxyUrl(trimmed.to_string()));
        }
    } else {
        match authority.rsplit_once(':') {
            Some((h, p)) => {
                let parsed_port = p
                    .parse::<u16>()
                    .map_err(|_| AgentChatError::InvalidProxyUrl(trimmed.to_string()))?;
                (h.to_string(), parsed_port)
            }
            None => (authority.to_string(), 80),
        }
    };

    if host.is_empty() || port == 0 {
        return Err(AgentChatError::InvalidProxyUrl(trimmed.to_string()));
    }

    if !is_loopback_host(&host) {
        return Err(AgentChatError::InvalidProxyUrl(format!(
            "http:// sem TLS é permitido apenas em loopback (127.0.0.1, localhost ou ::1); recebido '{host}'"
        )));
    }

    if path_prefix.contains("..") || path_prefix.contains('?') || path_prefix.contains('#') {
        return Err(AgentChatError::InvalidHeader(
            "prefixo de caminho inválido na URL do proxy".to_string(),
        ));
    }

    Ok((host, port, path_prefix))
}

/// Valida valor de cabeçalho HTTP (rejeitando CRLF e caracteres de controle).
pub fn validate_bearer_token_header(token: &str) -> Result<String, AgentChatError> {
    reject_control_chars("Authorization token", token)?;
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err(AgentChatError::MissingApiToken);
    }
    if trimmed.chars().any(char::is_whitespace) {
        return Err(AgentChatError::InvalidHeader(
            "token Bearer não pode conter espaços ou quebras de linha".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

#[derive(Deserialize)]
struct ProxySseData {
    #[serde(default)]
    text: String,
    #[serde(default)]
    done: bool,
    #[serde(default)]
    model: String,
    #[serde(default)]
    provider: String,
    #[serde(default)]
    error: Option<String>,
    #[serde(default, rename = "statusCode")]
    status_code: Option<u16>,
}

fn resolve_env_or_dotenv(key: &str) -> Option<String> {
    if let Ok(val) = env::var(key) {
        if !val.trim().is_empty() {
            return Some(val);
        }
    }

    // Fallback de leitura de `.env` relativo ao CWD apenas em builds de desenvolvimento
    // para impedir hijacking via diretório atual em binários empacotados de produção.
    #[cfg(debug_assertions)]
    {
        let candidates = [
            std::path::PathBuf::from(".env"),
            std::path::PathBuf::from("../../.env"),
            std::path::PathBuf::from("../../../.env"),
        ];

        for path in candidates {
            if let Ok(contents) = std::fs::read_to_string(&path) {
                for raw_line in contents.lines() {
                    let line = raw_line.trim();
                    if line.is_empty() || line.starts_with('#') {
                        continue;
                    }
                    if let Some((k, v)) = line.split_once('=') {
                        if k.trim() == key {
                            let cleaned =
                                v.trim().trim_matches('"').trim_matches('\'').to_string();
                            if !cleaned.is_empty() {
                                return Some(cleaned);
                            }
                        }
                    }
                }
            }
        }
    }

    None
}

async fn read_line_capped<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    timeout: Duration,
    max_bytes: usize,
) -> Result<Option<String>, AgentChatError> {
    let mut buf = Vec::new();
    loop {
        let available = tokio::time::timeout(timeout, reader.fill_buf())
            .await
            .map_err(|_| AgentChatError::Timeout)?
            .map_err(|err| AgentChatError::Transport(err.to_string()))?;

        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            return Ok(Some(String::from_utf8_lossy(&buf).into_owned()));
        }

        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            let take = nl_pos + 1;
            if buf.len().saturating_add(take) > max_bytes {
                return Err(AgentChatError::Transport(
                    "linha HTTP/SSE excedeu o limite de segurança".to_string(),
                ));
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            return Ok(Some(String::from_utf8_lossy(&buf).into_owned()));
        }

        let len = available.len();
        if buf.len().saturating_add(len) > max_bytes {
            return Err(AgentChatError::Transport(
                "linha HTTP/SSE excedeu o limite de segurança".to_string(),
            ));
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
}

fn process_sse_byte_buffer(
    sse_bytes: &mut Vec<u8>,
    flush_all: bool,
    on_chunk: &mut (dyn FnMut(RawSseChunk) + Send),
) -> Result<(), AgentChatError> {
    while let Some(nl_pos) = sse_bytes.iter().position(|&b| b == b'\n') {
        let line_bytes: Vec<u8> = sse_bytes.drain(..=nl_pos).collect();
        let line = String::from_utf8_lossy(&line_bytes);
        let trimmed = line.trim();
        if let Some(json_part) = trimmed.strip_prefix("data:") {
            handle_sse_data(json_part.trim(), on_chunk)?;
        }
    }
    if flush_all && !sse_bytes.is_empty() {
        let line = String::from_utf8_lossy(sse_bytes);
        let trimmed = line.trim();
        if let Some(json_part) = trimmed.strip_prefix("data:") {
            handle_sse_data(json_part.trim(), on_chunk)?;
        }
        sse_bytes.clear();
    }
    Ok(())
}

/// Executa troca HTTP/1.1 + parsing SSE/chunked sobre qualquer stream `AsyncRead + AsyncWrite`.
/// Usado pelo `HttpAgentProxyTransport` sobre `TcpStream` e testável de forma determinística via `tokio::io::duplex`.
pub async fn stream_http_sse_over_io<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
    request_raw: &str,
    timeout: Duration,
    on_chunk: &mut (dyn FnMut(RawSseChunk) + Send),
) -> Result<(), AgentChatError> {
    tokio::time::timeout(timeout, stream.write_all(request_raw.as_bytes()))
        .await
        .map_err(|_| AgentChatError::Timeout)?
        .map_err(|err| AgentChatError::Transport(err.to_string()))?;

    let mut reader = BufReader::new(stream);
    let status_line = read_line_capped(&mut reader, timeout, MAX_HTTP_LINE_BYTES)
        .await?
        .ok_or_else(|| {
            AgentChatError::Transport(
                "conexão encerrada pelo agent-proxy antes da resposta HTTP".to_string(),
            )
        })?;

    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| {
            AgentChatError::Transport(format!(
                "linha de status HTTP inválida recebida do agent-proxy: {}",
                status_line.trim()
            ))
        })?;

    let mut is_chunked = false;
    let mut header_count = 0usize;
    loop {
        header_count += 1;
        if header_count > MAX_HTTP_HEADERS {
            return Err(AgentChatError::Transport(
                "número excessivo de cabeçalhos HTTP na resposta do agent-proxy".to_string(),
            ));
        }
        let Some(header_line) = read_line_capped(&mut reader, timeout, MAX_HTTP_LINE_BYTES).await?
        else {
            break;
        };
        if header_line == "\r\n" || header_line == "\n" {
            break;
        }
        let lower = header_line.to_ascii_lowercase();
        if lower.starts_with("transfer-encoding:") && lower.contains("chunked") {
            is_chunked = true;
        }
    }

    if status_code >= 400 {
        let mut body_bytes = Vec::new();
        let mut limited = reader.take(MAX_ERROR_BODY_BYTES as u64);
        let _ = tokio::time::timeout(timeout, limited.read_to_end(&mut body_bytes)).await;
        let body_buf = String::from_utf8_lossy(&body_bytes);
        return Err(AgentChatError::HttpStatus {
            status: status_code,
            body: body_buf.trim().to_string(),
        });
    }

    let mut sse_bytes: Vec<u8> = Vec::new();
    loop {
        if is_chunked {
            let Some(size_line) =
                read_line_capped(&mut reader, timeout, MAX_HTTP_LINE_BYTES).await?
            else {
                break;
            };
            let size_hex = size_line.split(';').next().unwrap_or("").trim();
            if size_hex.is_empty() {
                continue;
            }
            let chunk_len = usize::from_str_radix(size_hex, 16)
                .map_err(|err| AgentChatError::Transport(format!("chunk inválido: {err}")))?;
            if chunk_len == 0 {
                break;
            }
            if chunk_len > MAX_HTTP_CHUNK_BYTES {
                return Err(AgentChatError::Transport(
                    "tamanho de chunk HTTP excedeu o limite máximo permitido".to_string(),
                ));
            }
            let mut chunk_buf = vec![0u8; chunk_len];
            tokio::time::timeout(timeout, reader.read_exact(&mut chunk_buf))
                .await
                .map_err(|_| AgentChatError::Timeout)?
                .map_err(|err| AgentChatError::Transport(err.to_string()))?;

            let _ = read_line_capped(&mut reader, timeout, 16).await?;

            if sse_bytes.len().saturating_add(chunk_buf.len()) > MAX_HTTP_CHUNK_BYTES {
                return Err(AgentChatError::Transport(
                    "buffer SSE excedeu o limite máximo permitido".to_string(),
                ));
            }
            sse_bytes.extend_from_slice(&chunk_buf);
            process_sse_byte_buffer(&mut sse_bytes, false, on_chunk)?;
        } else {
            let Some(line) = read_line_capped(&mut reader, timeout, MAX_HTTP_LINE_BYTES).await?
            else {
                break;
            };
            let trimmed = line.trim();
            if let Some(json_part) = trimmed.strip_prefix("data:") {
                handle_sse_data(json_part.trim(), on_chunk)?;
            }
        }
    }

    if is_chunked {
        process_sse_byte_buffer(&mut sse_bytes, true, on_chunk)?;
    }

    Ok(())
}

#[async_trait]
impl AgentTransport for HttpAgentProxyTransport {
    async fn stream_chat(
        &self,
        payload: &SendAgentMessagePayload,
        on_chunk: &mut (dyn FnMut(RawSseChunk) + Send),
    ) -> Result<(), AgentChatError> {
        let base_url = self
            .proxy_url_override
            .clone()
            .or_else(|| resolve_env_or_dotenv("AGENT_PROXY_URL"))
            .unwrap_or_else(|| DEFAULT_AGENT_PROXY_URL.to_string());
        let (host, port, prefix) = parse_http_host_port(&base_url)?;

        let raw_token = self
            .api_token_override
            .clone()
            .or_else(|| resolve_env_or_dotenv("AGENT_PROXY_API_TOKEN"))
            .ok_or(AgentChatError::MissingApiToken)?;
        let api_token = validate_bearer_token_header(&raw_token)?;

        let path = format!("{prefix}/v1/chat/stream");
        reject_control_chars("HTTP path", &path)?;

        let body_json = serde_json::json!({
            "messages": payload.messages,
            "systemInstruction": payload.system_instruction,
            "task": payload.task.clone().unwrap_or_else(|| "sql_generation".to_string()),
            "model": payload.model,
        })
        .to_string();

        let connect_host = host.trim_start_matches('[').trim_end_matches(']');
        let connect_fut = TcpStream::connect((connect_host, port));
        let stream = tokio::time::timeout(self.timeout, connect_fut)
            .await
            .map_err(|_| AgentChatError::Timeout)?
            .map_err(|err| AgentChatError::Transport(err.to_string()))?;

        // Valida o IP resolvido após conexão TCP para bloquear DNS rebinding via `localhost`.
        let peer_addr = stream
            .peer_addr()
            .map_err(|err| AgentChatError::Transport(err.to_string()))?;
        if !peer_addr.ip().is_loopback() {
            return Err(AgentChatError::InvalidProxyUrl(format!(
                "conexão HTTP recusada: endereço resolvido '{}' não é loopback",
                peer_addr.ip()
            )));
        }

        let request_raw = format!(
            "POST {path} HTTP/1.1\r\nHost: {host}:{port}\r\nContent-Type: application/json\r\nAccept: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\nAuthorization: Bearer {api_token}\r\n\r\n{body_json}",
            body_json.len()
        );

        stream_http_sse_over_io(stream, &request_raw, self.timeout, on_chunk).await
    }
}

fn handle_sse_data(
    data_str: &str,
    on_chunk: &mut (dyn FnMut(RawSseChunk) + Send),
) -> Result<(), AgentChatError> {
    if let Ok(parsed) = serde_json::from_str::<ProxySseData>(data_str) {
        if let Some(err_msg) = parsed.error {
            return Err(AgentChatError::HttpStatus {
                status: parsed.status_code.unwrap_or(502),
                body: err_msg,
            });
        }
        on_chunk(RawSseChunk {
            text: parsed.text,
            done: parsed.done,
            model: parsed.model,
            provider: parsed.provider,
        });
    }
    Ok(())
}
