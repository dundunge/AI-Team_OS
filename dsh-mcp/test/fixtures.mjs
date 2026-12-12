// Synthetic error fixtures for the fake DSH CLI.
const NO_HEALTHY_BODY = String.raw`503: {"code":"no_healthy_account","message":"<html>\r\n<head><title>401 Authorization Required</title></head>\r\n<body>\r\n<center><h1>401 Authorization Required</h1></center>\r\n<hr><center>openresty</center>\r\n<p><em>Powered by <a href=\"https://apisix.apache.org/\">APISIX</a>.</em></p></body>\r\n</html>","type":"api_error"}`

export const ERRORS = {
  // real samples
  no_healthy_account: { code: 'AUTH', message: NO_HEALTHY_BODY },
  account_timeout: { code: 'TIMEOUT', message: 'upstream_error: Account selection timed out. Retry after 1 second.' },
  stream_break: { code: 'PI_AI_ERROR', message: 'upstream_stream_break: Upstream stream ended prematurely; safe to retry' },
  // quota
  insufficient_balance: { code: 'QUOTA', message: '402: {"error":{"message":"Insufficient Balance","type":"unknown_error","param":null,"code":"invalid_request_error"}}' },
  quota_429: { code: 'RATE_LIMIT', message: '429: {"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}' },
  // credentials
  missing_credential: { code: 'MISSING_CREDENTIAL', message: 'No credential is configured for provider "deepseek-official".' },
  sign_in_required: { code: 'ACCOUNT_SIGN_IN_REQUIRED', message: 'Sign in to DeepSeek to use the account provider. The request destination must allow account authentication.' },
  http_401: { code: 'AUTH', message: '401: {"error":{"message":"Authentication Fails, Your api key is invalid","type":"authentication_error","code":"invalid_request_error"}}' },
  // other
  context_overflow: { code: 'CONTEXT_WINDOW_EXCEEDED', message: '400: This model\'s maximum context length is 131072 tokens. However, you requested 140211 tokens.' },
  bot_timeout: { code: 'PI_AI_ERROR', message: 'godot bot run_bots.sh timed out after 300 s' },
  dsh_timeout_plain: { code: 'TIMEOUT', message: 'Turn timed out after 1800000 ms' },
  // quota phrasings that v0.8.0 missed, and a generic rate-limit code wrapping an explicit balance error (AUDIT §3-3)
  quota_exceeded_pi: { code: 'PI_AI_ERROR', message: 'Request failed: quota exceeded for this API key.' },
  insufficient_credits_pi: { code: 'PI_AI_ERROR', message: 'Insufficient credits: top up your account to continue.' },
  rate_limit_balance: { code: 'RATE_LIMIT', message: '429: Insufficient Balance' },
  exceeded_quota_server: { code: 'SERVER', message: '503: You have exceeded your current quota.' },
  // not quota: the word alone, e.g. in a bot or tool error text
  quota_word_only: { code: 'PI_AI_ERROR', message: 'tool failed: quota.json not found in res://data' },
  // Channel refused by the provider.
  unapproved_channel: { code: 'INVALID_REQUEST', message: "400: {\"code\":\"content_blocked\",\"gateway_hint\":\"request content was rejected by content policy; adjust the prompt and retry\",\"message\":\"{\\\"code\\\":11128,\\\"msg\\\":\\\"Illegal API invocation from an unapproved channel\\\",\\\"requestId\\\":\\\"662c2ed69d504d79ee5b7d5f018b4e51\\\",\\\"retry_policy\\\":{\\\"retry\\\":false},\\\"displayMsg\\\":{\\\"en\\\":\\\"Request blocked. Please send it again\\\",\\\"zh\\\":\\\"请求被拦截，请重新发送\\\",\\\"zh-hant\\\":\\\"請求已被攔截，請重新傳送\\\"},\\\"displayTips\\\":{\\\"en\\\":\\\"This call failed channel verification, possibly because it was not sent from an official client. Please resend from the official client.\\\",\\\"zh\\\":\\\"这次调用没通过渠道校验，可能不是官方客户端发出的。请用官方版本重新发送。\\\",\\\"zh-hant\\\":\\\"本次呼叫未通過通路驗證，可能不是官方用戶端發出。請使用官方版本重新傳送。\\\"},\\\"actions\\\":[\\\"EDIT_INPUT\\\",\\\"SUBMIT_FEEDBACK\\\"]}\",\"type\":\"api_error\"}" },
  // a real content-policy block without the channel markers stays "other"
  content_blocked_plain: { code: 'INVALID_REQUEST', message: '400: {"code":"content_blocked","message":"prompt violates content policy","type":"api_error"}' },
  // misc transient
  server_502: { code: 'SERVER', message: '502: Bad Gateway' },
  network: { code: 'TRANSPORT', message: 'fetch failed: ECONNRESET' },
}
