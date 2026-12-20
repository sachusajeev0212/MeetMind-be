const os = require("node:os");
const path = require("node:path");

async function loadTransformers() {
  const transformers = await import("@huggingface/transformers");
  transformers.env.cacheDir = process.env.MODEL_CACHE_DIR ||
    path.join(os.homedir(), ".cache", "meetmind");
  return transformers;
}

module.exports = loadTransformers;
