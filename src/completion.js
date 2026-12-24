function messageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("");
  }
  return "";
}

function cleanAnswer(text) {
  return String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .replace(/^[\s\S]*<\/think>/i, "")
    .trim();
}

function looksLikeScratchpad(text) {
  return /^(?:(?:okay|ok|alright|hmm|wait|first|so)[,.]?\s+)*(?:let me (?:think|see|look|analy[sz]e|check|break)|let's (?:see|think|look|analy[sz]e|break)|the user (?:is|asked|asks|wants|says|said|sent|wrote)|(?:i|we) need to (?:respond|answer|figure|analy[sz]e|think|look|write|solve))/i.test(
    text.trim(),
  );
}

function answerFrom(text) {
  const clean = cleanAnswer(text);
  if (!clean) return "";
  if (!looksLikeScratchpad(clean)) return clean;
  const fenced = clean.indexOf("```");
  return fenced === -1 ? "" : clean.slice(fenced).trim();
}

export function parseCompletion(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed.startsWith("data:")) return JSON.parse(trimmed);

  let content = "";
  let reasoning = "";
  for (const line of trimmed.split(/\r?\n/)) {
    const payload = line.startsWith("data:") ? line.slice(5).trim() : "";
    if (!payload || payload === "[DONE]") continue;
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      continue;
    }
    const choice = chunk.choices?.[0] ?? {};
    const piece = choice.delta ?? choice.message ?? {};
    if (typeof piece.content === "string") content += piece.content;
    else if (Array.isArray(piece.content)) content += messageText(piece.content);
    if (typeof piece.reasoning_content === "string") reasoning += piece.reasoning_content;
  }

  return { choices: [{ message: { content, reasoning_content: reasoning } }] };
}

export function visibleAnswer(message = {}) {
  const content = answerFrom(messageText(message.content));
  if (content) return content;
  const reasoning = answerFrom(messageText(message.reasoning_content || message.reasoning));
  const fenced = reasoning.indexOf("```");
  return fenced === -1 ? "" : reasoning.slice(fenced).trim();
}

export function completionText(raw) {
  const parsed = parseCompletion(raw);
  return visibleAnswer(parsed?.choices?.[0]?.message ?? {});
}
