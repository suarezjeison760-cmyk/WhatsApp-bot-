/**
 * ============================================================================
 *  WhatsApp Sticker Bot — stickers animados y con sonido
 * ============================================================================
 *  Bot de WhatsApp construido con Baileys + FFmpeg.
 *
 *  Comandos:
 *    /sticker          -> imagen o video  => sticker WebP (512x512)
 *    /sticker_audio    -> video/imagen (+ audio opcional) => sticker con sonido
 *                         (WebM VP9 + Opus, formato que WhatsApp sí admite)
 *    /help  | /menu    -> ayuda
 *    /ping             -> latencia del bot
 *
 *  Nota técnica importante:
 *  El contenedor WebP **no** soporta pista de audio (no existe "WebP con audio").
 *  WhatsApp usa WebM (VP9 + Opus, máx. 3 s recomendados) para los stickers con
 *  sonido. Por eso este bot produce:
 *     - stickers sin audio  -> .webp animado (máx. 6 s)
 *     - stickers con audio  -> .webm (VP9 + Opus)
 *
 *  Ejecutar:  npm install && node index.js
 * ============================================================================
 */

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  getContentType,
  jidNormalizedUser,
} = require("@whiskeysockets/baileys");
const { Boom } = require("@hapi/boom");
const pino = require("pino");
const readline = require("readline");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const ffmpeg = require("fluent-ffmpeg");
const ffmpegPath = require("ffmpeg-static");
const chalk = require("chalk");

// ---------------------------------------------------------------------------
// 1. Configuración de FFmpeg
// ---------------------------------------------------------------------------
ffmpeg.setFfmpegPath(ffmpegPath);

const CONFIG = {
  authFolder: path.join(__dirname, "auth_info_baileys"), // sesión persistente
  tempDir: path.join(os.tmpdir(), "wa-sticker-bot"),
  maxSize: 512, // WhatsApp exige 512x512
  maxAnimatedSeconds: 6, // límite razonable para WebP animado
  maxSoundSeconds: 3, // límite recomendado para stickers con audio
  maxAnimatedBytes: 500 * 1024, // ~500 KB
  maxSoundBytes: 1024 * 1024, // ~1 MB
  stickerQuality: 90,
  fps: 15,
  prefix: "/",
};

fs.mkdirSync(CONFIG.tempDir, { recursive: true });

const log = pino({ level: "silent" });

/** Utilidad de log con fecha legible. */
function logInfo(...args) {
  console.log(chalk.cyan(`[${new Date().toLocaleTimeString()}]`), ...args);
}

/** Genera un nombre temporal único. */
function tempFile(ext) {
  return path.join(CONFIG.tempDir, `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${ext}`);
}

/** Borra archivos temporales sin romper el proceso si falla. */
function cleanup(...files) {
  for (const file of files) {
    if (!file) continue;
    fs.unlink(file, () => {});
  }
}

// ---------------------------------------------------------------------------
// 2. Helpers de FFmpeg
// ---------------------------------------------------------------------------

/** Escala + padding para obtener un cuadrado perfecto sin deformar. */
function squareFilter(size) {
  return [
    `scale=${size}:${size}:force_original_aspect_ratio=decrease`,
    `pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
    "setsar=1",
  ].join(",");
}

/** Convierte una imagen estática (jpg/png/webp) en sticker WebP 512x512. */
function imageToSticker(input, output) {
  return new Promise((resolve, reject) => {
    ffmpeg(input)
      .on("error", reject)
      .on("end", () => resolve(output))
      .outputOptions([
        "-vf",
        squareFilter(CONFIG.maxSize),
        "-c:v",
        "libwebp",
        "-lossless",
        "0",
        "-q:v",
        String(CONFIG.stickerQuality),
        "-compression_level",
        "4",
        "-preset",
        "picture",
        "-loop",
        "0",
        "-an",
      ])
      .output(output)
      .run();
  });
}

/**
 * Convierte un video / GIF en sticker WebP animado (sin audio, máx 6 s).
 * `-loop 0` = animación infinita; `-an` = sin pista de audio.
 */
function videoToAnimatedSticker(input, output, seconds = CONFIG.maxAnimatedSeconds) {
  const duration = Math.min(Number(seconds) || CONFIG.maxAnimatedSeconds, CONFIG.maxAnimatedSeconds);
  return new Promise((resolve, reject) => {
    ffmpeg(input)
      .on("error", reject)
      .on("end", () => resolve(output))
      .outputOptions([
        "-t",
        String(duration),
        "-vf",
        `fps=${CONFIG.fps},${squareFilter(CONFIG.maxSize)}`,
        "-an",
        "-c:v",
        "libwebp_anim",
        "-lossless",
        "0",
        "-q:v",
        String(CONFIG.stickerQuality),
        "-compression_level",
        "4",
        "-loop",
        "0",
        "-preset",
        "default",
      ])
      .output(output)
      .run();
  });
}

/**
 * Crea un sticker CON SONIDO en formato WebM (VP9 + Opus).
 * @param {string} input      video (o imagen + audio separado)
 * @param {string} output     archivo .webm resultante
 * @param {string|null} audio pista de audio opcional que se mezcla/reemplaza
 * @param {number} seconds    duración máxima (recomendado 3 s)
 */
function mediaToSoundSticker(input, output, audio = null, seconds = CONFIG.maxSoundSeconds) {
  const duration = Math.min(Number(seconds) || CONFIG.maxSoundSeconds, CONFIG.maxSoundSeconds);
  return new Promise((resolve, reject) => {
    const command = ffmpeg(audio ? input : input).on("error", reject);
    if (audio) command.input(audio);
    command
      .on("end", () => resolve(output))
      .outputOptions([
        "-t",
        String(duration),
        "-map",
        "0:v:0",
        "-map",
        audio ? "1:a:0" : "0:a:0?",
        "-vf",
        `fps=${CONFIG.fps},${squareFilter(CONFIG.maxSize)}`,
        "-c:v",
        "libvpx-vp9",
        "-b:v",
        "220k",
        "-crf",
        "30",
        "-row-mt",
        "1",
        "-deadline",
        "realtime",
        "-cpu-used",
        "8",
        "-c:a",
        "libopus",
        "-b:a",
        "48k",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-shortest",
        "-f",
        "webm",
      ])
      .output(output)
      .run();
  });
}

/**
 * Si el usuario pidió sticker con sonido a partir de una IMAGEN y no envió
 * audio, se genera una pista de ejemplo para que el sticker no llegue mudo.
 */
function generatePlaceholderAudio(seconds) {
  const output = tempFile("m4a");
  return new Promise((resolve, reject) => {
    ffmpeg()
      .input("sine=frequency=523.25:duration=" + seconds)
      .on("error", reject)
      .on("end", () => resolve(output))
      .outputOptions(["-c:a", "aac", "-b:a", "64k"])
      .output(output)
      .run();
  });
}

// ---------------------------------------------------------------------------
// 3. Descarga y detección de medios
// ---------------------------------------------------------------------------

/** Descarga el buffer del mensaje (imagen, video, audio o documento). */
async function downloadMessageMedia(message) {
  const buffer = await downloadMediaMessage(message, "buffer", {}, { logger: log, reuploadRequest: null });
  return buffer && buffer.length > 0 ? buffer : null;
}

/** Devuelve el tipo de contenido del mensaje real (imagen, video, audio...). */
function getMediaType(message) {
  const type = getContentType(message);
  if (!type) return null;
  if (["imageMessage", "videoMessage", "audioMessage", "documentMessage", "stickerMessage"].includes(type)) {
    return type.replace("Message", "").toLowerCase();
  }
  return null;
}

/** Obtiene el texto de un mensaje soportando respuestas y citados. */
function getMessageText(message) {
  const type = getContentType(message);
  if (!type) return "";
  const content = message[type];
  if (!content) return "";
  if (typeof content.text === "string") return content.text;
  if (typeof content.caption === "string") return content.caption;
  return "";
}

/** Busca el mensaje citado (responder a una imagen/video con el comando). */
function getQuotedMessage(message) {
  const context = message?.extendedTextMessage?.contextInfo;
  if (!context?.quotedMessage) return null;
  return { message: context.quotedMessage, type: getContentType(context.quotedMessage) };
}

// ---------------------------------------------------------------------------
// 4. Lógica principal de conversión (usada por ambos comandos)
// ---------------------------------------------------------------------------

/**
 * Convierte un buffer entrante en sticker y devuelve los datos listos para enviar.
 * @param {Buffer} buffer       medio original
 * @param {string} mimeType     mime del medio original
 * @param {boolean} withAudio   si se desea sticker con sonido
 * @param {Buffer|null} extraAudio audio adicional enviado por el usuario
 */
async function buildSticker(buffer, mimeType, withAudio, extraAudio = null) {
  const input = tempFile(path.extname(mimeType ? "." + mimeType.split("/")[1] : "") || ".bin");
  fs.writeFileSync(input, buffer);

  let audioFile = null;
  if (extraAudio) {
    audioFile = tempFile(".m4a");
    fs.writeFileSync(audioFile, extraAudio);
  }

  let output;
  let mimetype;
  let filename;

  try {
    if (withAudio) {
      // Sticker con sonido => WebM (VP9 + Opus)
      if (!audioFile && mimeType.startsWith("image")) {
        audioFile = await generatePlaceholderAudio(CONFIG.maxSoundSeconds);
      }
      output = tempFile("webm");
      await mediaToSoundSticker(input, output, audioFile);
      mimetype = "video/webm";
      filename = "sticker_con_sonido.webm";
      if (fs.statSync(output).size > CONFIG.maxSoundBytes) {
        cleanup(output);
        throw new Error("El sticker con sonido supera el tamaño máximo permitido (1 MB).");
      }
    } else {
      // Sticker sin sonido => WebP (estático o animado)
      const isVideo = mimeType.startsWith("video") || mimeType.includes("gif");
      output = tempFile("webp");
      if (isVideo) await videoToAnimatedSticker(input, output);
      else await imageToSticker(input, output);
      mimetype = "image/webp";
      filename = "sticker.webp";
      if (fs.statSync(output).size > CONFIG.maxAnimatedBytes) {
        logInfo("Advertencia: sticker mayor a 500 KB, puede no enviarse bien.");
      }
    }
    // Limpieza de los archivos de entrada (se conservan solo los necesarios).
    cleanup(input, audioFile);
    return { output, mimetype, filename };
  } catch (error) {
    cleanup(input, audioFile, output);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// 5. Mensajes automáticos del bot
// ---------------------------------------------------------------------------

const HELP_TEXT = `🎯 *Sticker Bot* — comandos disponibles

*/sticker*
Envía una imagen o video (o responde a uno) con el comando para recibir un sticker WebP 512x512.

*/sticker_audio*
Crea un sticker con sonido a partir de un video. Si además envías un audio, se mezcla con el video.

Ejemplo:
1️⃣ Envía el video con el texto  /sticker_audio
2️⃣ (Opcional) responde al video con un audio y escribe /sticker_audio

*/help* · */menu* — muestra esta ayuda
*/ping* — comprueba que el bot responde`;

// ---------------------------------------------------------------------------
// 6. Conexión con Baileys
// ---------------------------------------------------------------------------

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(CONFIG.authFolder);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false, // lo manejamos nosotros con readline
    logger: log,
    browser: ["Sticker Bot", "Chrome", "120.0.0"],
    getMessage: async () => ({ conversation: "" }),
  });

  // --- QR en la consola -----------------------------------------------------
  readline.createInterface({ input: process.stdin, output: process.stdout }).on("line", () => {});

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      const qrTerminal = require("qrcode-terminal");
      console.clear();
      console.log(chalk.green.bold("\n 📱 Escanea este QR desde WhatsApp:"));
      console.log(chalk.gray("    WhatsApp > Dispositivos vinculados > Vincular dispositivo\n"));
      qrTerminal.generate(qr, { small: true });
    }

    if (connection === "open") {
      logInfo(chalk.green("✅ Sesión iniciada. El bot está escuchando mensajes..."));
    }

    if (connection === "close") {
      const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      logInfo(chalk.yellow("Conexión cerrada. Reconectando:", shouldReconnect));
      if (shouldReconnect) startBot();
      else {
        logInfo(chalk.red("Sesión cerrada. Borra la carpeta auth_info_baileys y vuelve a iniciar."));
        process.exit(1);
      }
    }
  });

  // --- Mensajes entrantes ---------------------------------------------------
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const message of messages) {
      await handleMessage(sock, message).catch((error) => {
        logInfo(chalk.red("Error procesando mensaje:"), error.message);
      });
    }
  });

  return sock;
}

/** Procesa un mensaje individual: descarga el medio y responde. */
async function handleMessage(sock, msg) {
  if (!msg.message || msg.key.fromMe) return;

  const jid = jidNormalizedUser(msg.key.remoteJid);
  const type = getContentType(msg.message);
  const text = (getMessageText(msg.message) || "").trim();
  const mediaType = getMediaType(msg.message);
  const quoted = getQuotedMessage(msg.message);

  // El comando puede venir en el texto del mensaje o en el caption del medio.
  const rawCommand = text.toLowerCase();
  const wantsSticker = rawCommand.startsWith(`${CONFIG.prefix}sticker`) || rawCommand === `${CONFIG.prefix}s`;
  const wantsSound = rawCommand.startsWith(`${CONFIG.prefix}sticker_audio`) || rawCommand === `${CONFIG.prefix}sa`;
  const wantsHelp = rawCommand.startsWith(`${CONFIG.prefix}help`) || rawCommand.startsWith(`${CONFIG.prefix}menu`);
  const wantsPing = rawCommand.startsWith(`${CONFIG.prefix}ping`);

  // Duración solicitada opcional: "/sticker_audio 5"
  const secondsArg = Number((rawCommand.match(/(\d+(?:\.\d+)?)\s*$/) || [])[1]);

  if (wantsHelp) {
    await sock.sendMessage(jid, { text: HELP_TEXT });
    return;
  }

  if (wantsPing) {
    const start = Date.now();
    await sock.sendMessage(jid, { text: "🏓 Pong!" });
    logInfo(`Latencia ${Date.now() - start} ms`);
    return;
  }

  if (!wantsSticker && !wantsSound) return;

  await sock.sendPresenceUpdate("composing", jid);

  try {
    // 1. Localizar el medio: el propio mensaje o el mensaje citado.
    let mediaBuffer = null;
    let mimeType = "";
    let extraAudio = null;

    if (["image", "video", "document"].includes(mediaType)) {
      mediaBuffer = await downloadMessageMedia(msg.message);
      mimeType = msg.message[type].mimetype || "";
    } else if (quoted && ["image", "video", "document", "sticker"].includes(quoted.type)) {
      mediaBuffer = await downloadMessageMedia(quoted.message);
      mimeType = quoted.message[quoted.type].mimetype || "";
    }

    if (!mediaBuffer) {
      await sock.sendMessage(jid, {
        text: "⚠️ Necesito un medio.\n\nEnvía una *imagen* o *video* junto con el comando, o *responde* a un mensaje con /sticker.",
      });
      return;
    }

    // 2. El audio extra se toma de un mensaje citado de tipo audio.
    if (quoted && quoted.type === "audio") {
      extraAudio = await downloadMessageMedia(quoted.message);
    }

    // 3. Convertir.
    const sticker = await buildSticker(mediaBuffer, mimeType, wantsSound, extraAudio);

    // 4. Enviar el sticker al chat.
    await sock.sendMessage(jid, {
      sticker: fs.readFileSync(sticker.output),
      mimetype: sticker.mimetype,
      fileName: sticker.filename,
    });

    logInfo(chalk.green(`Sticker enviado a ${jid} (${sticker.mimetype})`));
    cleanup(mediaBuffer && null, sticker.output);
  } catch (error) {
    logInfo(chalk.red("Fallo la conversión:"), error.message);
    await sock.sendMessage(jid, {
      text: `❌ No pude convertir ese archivo.\n\n*Motivo:* ${error.message}\n\nPrueba con JPG, PNG, GIF, MP4 o WEBM.`,
    });
  } finally {
    await sock.sendPresenceUpdate("paused", jid);
  }
}

// ---------------------------------------------------------------------------
// 7. Arranque
// ---------------------------------------------------------------------------
startBot().catch((error) => {
  console.error("💥 Error fatal al iniciar el bot:", error);
  process.exit(1);
});
