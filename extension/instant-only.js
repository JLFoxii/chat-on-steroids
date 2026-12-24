// This fork sends everything on GPT-6.2 Instant, the model that does not use the shared allowance.
// Loaded before chatgpt-dom.js, which reads it on every model selection.
globalThis.COS_INSTANT_ONLY = true;
