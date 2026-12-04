# WhatsApp Sticker Bot (Baileys + FFmpeg)

Bot de WhatsApp que convierte **imágenes y videos** en **stickers** y permite
crear **stickers con sonido**.

## ⚠️ Nota técnica importante (léela primero)

El contenedor **WebP no admite pista de audio**. No existe "WebP con audio".
WhatsApp usa **WebM (VP9 + Opus)** para sus *video stickers* (los que suenan).
Por eso este bot genera dos formatos distintos:

| Comando | Entrada | Salida | Códec | Límite |
|---|---|---|---|---|
| `/sticker` | JPG/PNG/WEBP | `sticker.webp` | WebP (lossy) | 512x512, <100 KB |
| `/sticker` | MP4/GIF/WEBM | `sticker.webp` animado | `libwebp_anim` | 512x512, 6 s, <500 KB |
| `/sticker_audio` | MP4/WEBM (con audio propio) | `sticker_con_sonido.webm` | VP9 + Opus | 512x512, 3 s, <1 MB |
| `/sticker_audio` | Imagen + audio citado | `sticker_con_sonido.webm` | VP9 + Opus | 512x512, 3 s |

Si envías una imagen sin audio con `/sticker_audio`, el bot genera una pista de
ejemplo para que el sticker no llegue mudo.

## 🚀 Instalación

```bash
mkdir whatsapp-sticker-bot && cd whatsapp-sticker-bot
# guarda aquí index.js y package.json
npm install
node index.js
```

FFmpeg se instala automáticamente con `ffmpeg-static`, por lo que **no necesitas
instalar FFmpeg en el sistema**. Si quieres usar tu propio binario:

```bash
export FFMPEG_PATH=/usr/bin/ffmpeg
```

## 📱 Conexión

1. Ejecuta `node index.js`.
2. Aparece un **QR** en la terminal (`qrcode-terminal`).
3. En WhatsApp: `Dispositivos vinculados` → `Vincular dispositivo`.
4. La sesión queda guardada en `auth_info_baileys/`, así que en los siguientes
   arranques **no vuelve a pedir el QR**.
5. Si la sesión se invalida, borra la carpeta `auth_info_baileys` y repite.

## 🤖 Comandos

| Comando | Qué hace |
|---|---|
| `/sticker` | Convierte imagen o video en sticker WebP |
| `/sticker_audio 3` | Sticker con sonido, 3 segundos de duración |
| `/help`, `/menu` | Ayuda |
| `/ping` | Comprueba que el bot responde |

Puedes enviar el medio **junto con el comando** (caption) o **responder** a un
mensaje ya enviado con el comando.

## 🧠 Estructura del código (`index.js`)

1. **Configuración de FFmpeg** — `ffmpeg.setFfmpegPath(ffmpegPath)`.
2. **Helpers de FFmpeg** — `squareFilter()` (escala + padding), `imageToSticker()`,
   `videoToAnimatedSticker()`, `mediaToSoundSticker()`, `generatePlaceholderAudio()`.
3. **Descarga de medios** — `downloadMediaMessage` de Baileys.
4. **Conversión** — `buildSticker()` decide WebP o WebM según el comando.
5. **Conexión Baileys** — QR, reconexión automática y guardado de credenciales.
6. **Manejo de mensajes** — `handleMessage()` con `try/catch` para que un archivo
   inválido no tumbe el proceso.
7. **Limpieza** — `cleanup()` borra los temporales después de enviar el sticker.

## 🛠️ Ajustes (`CONFIG`)

```js
const CONFIG = {
  maxSize: 512,             // WhatsApp exige 512x512
  maxAnimatedSeconds: 6,    // WebP animado
  maxSoundSeconds: 3,       // sticker con audio
  stickerQuality: 90,
  fps: 15,
};
```

## ⚠️ Aviso

Baileys es una librería **no oficial**. Automatizar cuentas puede incumplir los
términos de servicio de WhatsApp: usa una cuenta secundaria y no hagas spam.
