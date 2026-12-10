// MUST be the first import: loads backend/.env before anything reads process.env.
import { ENV_FILE_FOUND, ENV_PATH } from "./src/env.js";

import cors from "cors";
import express from "express";
import multer from "multer";
import { AppError } from "./src/errors.js";
import { ALL_PROVIDERS, configuredProviders } from "./src/providers/index.js";

const PORT = Number(process.env.PORT) || 5050;
const MAX_FILE_MB = 10;

// Browsers report these MIME types for .jpg/.jpeg, .png and .webp files.
const MIME_BY_EXT = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const ALLOWED_TYPES = new Set(["image/jpeg", "image/jpg", "image/pjpeg", "image/png", "image/webp"]);

const app = express();
app.use(cors({ origin: "*" }));

const upload = multer({
  storage: multer.memoryStorage(), // images stay in memory and are never written to disk
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = file.originalname.split(".").pop()?.toLowerCase();
    if (ALLOWED_TYPES.has(file.mimetype) || MIME_BY_EXT[ext]) return cb(null, true);
    cb(new AppError(415, "UNSUPPORTED_FILE", "Unsupported file type. Please upload a JPG, JPEG, PNG or WEBP image."));
  },
});

/**
 * Detects the real image type from its first bytes (magic numbers), so a renamed
 * text file is rejected and every provider receives the correct MIME type.
 */
function detectImageMime(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

function missingKeysMessage() {
  return (
    "No AI provider configured. Open backend/.env and paste at least one free API key: " +
    "GEMINI_API_KEY (https://aistudio.google.com/apikey), GROQ_API_KEY (https://console.groq.com/keys) " +
    "or OPENROUTER_API_KEY (https://openrouter.ai/keys). Save the file — the dev server restarts automatically." +
    (ENV_FILE_FOUND ? "" : " (backend/.env does not exist yet: copy backend/.env.example to backend/.env.)")
  );
}

// Never returns key values — only whether each key is loaded.
app.get("/api/health", (_req, res) => {
  const active = configuredProviders();
  res.set("Cache-Control", "no-store").json({
    status: "ok",
    aiReady: active.length > 0,
    activeProvider: active[0]?.label() ?? null,
    providers: active.map((p) => p.label()),
    keys: Object.fromEntries(ALL_PROVIDERS.map((p) => [p.apiKeyEnv, p.isConfigured()])),
    envFileFound: ENV_FILE_FOUND,
    uptimeSeconds: Math.round(process.uptime()),
  });
});

async function analyzeHandler(req, res) {
  if (!req.file) {
    throw new AppError(400, "NO_FILE", 'No image received. Send the photo in a form field named "image".');
  }
  const mimeType = detectImageMime(req.file.buffer);
  if (!mimeType) {
    throw new AppError(415, "INVALID_IMAGE", "This file is not a valid image. Please upload a real JPG, PNG or WEBP photo.");
  }

  const providers = configuredProviders();
  if (providers.length === 0) throw new AppError(503, "NO_API_KEY", missingKeysMessage());

  const failures = [];
  for (const provider of providers) {
    try {
      const result = await provider.run(req.file.buffer, mimeType);
      return res.json({ result, provider: provider.label(), analyzedAt: new Date().toISOString() });
    } catch (err) {
      if (err instanceof AppError && err.final) throw err; // e.g. NOT_A_PLANT — a definitive answer
      console.warn(`[analyze] ${provider.name} failed → ${err.message}`);
      failures.push({ provider, err });
    }
  }

  // Every configured provider failed.
  if (failures.length === 1) throw failures[0].err;
  const last = failures.at(-1).err;
  throw new AppError(
    last.status || 502,
    "ALL_PROVIDERS_FAILED",
    "All AI providers failed. " + failures.map(({ provider, err }) => `${provider.label()}: ${err.message}`).join(" | ")
  );
}

app.post("/api/analyze", upload.single("image"), analyzeHandler);
app.post("/api/analyze-plant", upload.single("image"), analyzeHandler); // backwards-compatible alias

app.use("/api", (_req, _res, next) => next(new AppError(404, "NOT_FOUND", "API route not found.")));

// Central error handler — every error leaves as { error: { code, message } }.
app.use((err, _req, res, _next) => {
  let status = 500;
  let code = "SERVER_ERROR";
  let message = "Something went wrong on the server. Please try again.";

  if (err instanceof AppError) {
    ({ status, code, message } = err);
  } else if (err instanceof multer.MulterError) {
    status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    code = err.code;
    message =
      err.code === "LIMIT_FILE_SIZE"
        ? `Image is too large. The maximum size is ${MAX_FILE_MB} MB.`
        : 'Upload failed. Send exactly one image in the "image" field.';
  } else {
    console.error("[server]", err);
  }
  res.status(status).json({ error: { code, message } });
});

app.listen(PORT, () => {
  const active = configuredProviders();
  console.log(`🌱 AgriScan backend running at http://localhost:${PORT}`);
  console.log(`   .env file: ${ENV_FILE_FOUND ? ENV_PATH : "NOT FOUND — copy .env.example to .env"}`);
  if (active.length) {
    console.log(`   AI providers (in fallback order): ${active.map((p) => p.label()).join(" → ")}`);
  } else {
    console.log("   ⚠️  No API keys set. Paste GEMINI_API_KEY, GROQ_API_KEY or OPENROUTER_API_KEY into backend/.env");
  }
});
