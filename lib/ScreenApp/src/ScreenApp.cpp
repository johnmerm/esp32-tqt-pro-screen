#include "ScreenApp.h"

#include <WiFi.h>
#include <SPI.h>
#include <LittleFS.h>
#include <JPEGDEC.h>

#include "index_html.h"
#include "wifi_manager.h"

// ─── Display ─────────────────────────────────────────────────────────────────
// Pins and driver (GC9A01, 128x128) are defined in:
//   lib/TFT_eSPI/User_Setups/Setup211_LilyGo_T_QT_Pro_S3.h
// Backlight is active-LOW (TFT_BACKLIGHT_ON = 0), handled by tft.init().

#define DISP_W      128
#define DISP_H      128
#define FRAME_BYTES (DISP_W * DISP_H * 2)   // RGB565, 32 768 bytes
#define FRAME_PATH  "/frame.bin"

// Animations (POST /anim): a "TQA1" file played in a loop from LittleFS. Layout, little-endian:
//   header  "TQA1", u16 width, u16 height, u16 frame count, u16 flags (0)      = 12 bytes
//   frames  u16 delay ms, u16 reserved (0), u32 JPEG length, baseline JPEG bytes
// Made by the MCP server / tools from GIFs and videos (ffmpeg) or rendered frames.
#define ANIM_PATH     "/anim.bin"
#define ANIM_TMP      "/anim.tmp"
#define ANIM_HDR      12
#define ANIM_MAX_JPEG 24576     // per frame
#define ANIM_FS_SLACK 16384     // keep this much LittleFS free

#define TOAST_Y     108
#define TOAST_H     (DISP_H - TOAST_Y)

namespace {

TFT_eSPI       g_tft;
AsyncWebServer g_server(80);

uint8_t frameBuf[FRAME_BYTES];   // what is on screen
uint8_t rxBuf[FRAME_BYTES];      // upload in progress (written by the async_tcp task)
volatile bool frameReady = false;
bool hasFrame = false;

uint32_t toastUntil = 0;         // 0 = no toast showing

void pushFrameToDisplay() {
    // While a toast shows, leave its band alone (animations keep drawing above it).
    g_tft.pushImage(0, 0, DISP_W, toastUntil ? TOAST_Y : DISP_H, (uint16_t*)frameBuf);
}

// ─── Animation playback (loop task) ──────────────────────────────────────────

JPEGDEC  jpeg;
File     animFile;
bool     animPlaying = false;
uint16_t animFrames = 0, animIndex = 0;
uint32_t animNext = 0;
uint8_t* jpegBuf = nullptr;

// Upload state, shared with the async_tcp task.
File          upFile;
volatile int  upStatus = 0;           // HTTP error for the upload in progress, 0 = fine
volatile bool upStarting = false;     // async task asks the loop to drop the old animation...
volatile bool upAck = false;          // ...and waits for this
volatile bool upDone = false;         // new animation complete in ANIM_TMP
volatile bool animDeleteReq = false;

uint16_t rd16(const uint8_t* p) { return p[0] | (p[1] << 8); }
uint32_t rd32(const uint8_t* p) { return p[0] | (p[1] << 8) | (p[2] << 16) | ((uint32_t)p[3] << 24); }

int jpegDraw(JPEGDRAW* d) {
    uint16_t* fb = (uint16_t*)frameBuf;
    int w = min((int)d->iWidth, DISP_W - d->x);
    for (int y = 0; y < d->iHeight && d->y + y < DISP_H; y++)
        if (w > 0) memcpy(&fb[(d->y + y) * DISP_W + d->x], &d->pPixels[y * d->iWidth], w * 2);
    return 1;
}

void stopAnim() {
    if (animFile) animFile.close();
    animPlaying = false;
    free(jpegBuf);
    jpegBuf = nullptr;
}

// Opens ANIM_PATH, checks every frame header, and starts playing. False if there is none or
// it is broken.
bool startAnim() {
    stopAnim();
    animFile = LittleFS.open(ANIM_PATH, "r");
    if (!animFile) return false;
    uint8_t h[ANIM_HDR];
    size_t size = animFile.size();
    bool ok = animFile.read(h, ANIM_HDR) == ANIM_HDR && memcmp(h, "TQA1", 4) == 0 &&
              rd16(h + 4) == DISP_W && rd16(h + 6) == DISP_H && rd16(h + 8) > 0;
    uint16_t frames = ok ? rd16(h + 8) : 0;
    for (uint16_t i = 0; ok && i < frames; i++) {
        uint8_t fh[8];
        ok = animFile.read(fh, 8) == 8;
        uint32_t len = ok ? rd32(fh + 4) : 0;
        ok = ok && len > 0 && len <= ANIM_MAX_JPEG && animFile.position() + len <= size &&
             animFile.seek(animFile.position() + len);
    }
    ok = ok && animFile.position() == size;
    if (ok) jpegBuf = (uint8_t*)malloc(ANIM_MAX_JPEG);
    if (!ok || !jpegBuf) {
        Serial.println("[ANIM] invalid animation file");
        stopAnim();
        return false;
    }
    animFrames = frames;
    animIndex = 0;
    animFile.seek(ANIM_HDR);
    animNext = millis();
    animPlaying = true;
    hasFrame = true;
    Serial.printf("[ANIM] playing %u frames (%u bytes)\n", frames, (unsigned)size);
    return true;
}

void playNextFrame() {
    if (animIndex >= animFrames) {
        animFile.seek(ANIM_HDR);
        animIndex = 0;
    }
    uint8_t fh[8];
    if (animFile.read(fh, 8) != 8) { stopAnim(); return; }
    uint16_t delayMs = rd16(fh);
    uint32_t len = rd32(fh + 4);
    if (len > ANIM_MAX_JPEG || animFile.read(jpegBuf, len) != len) { stopAnim(); return; }
    animIndex++;
    if (jpeg.openRAM(jpegBuf, len, jpegDraw)) {
        jpeg.setPixelType(RGB565_LITTLE_ENDIAN);   // same byte order as /frame uploads
        jpeg.decode(0, 0, 0);
        jpeg.close();
        pushFrameToDisplay();
    }
    uint32_t now = millis();
    animNext += delayMs ? delayMs : 100;
    if ((int32_t)(now - animNext) > 250) animNext = now;   // fell behind: don't race to catch up
}

void drawIdleScreen() {
    g_tft.fillScreen(TFT_BLACK);
    g_tft.setTextSize(1);
    g_tft.setCursor(0, 44);
    g_tft.setTextColor(TFT_CYAN, TFT_BLACK);
    g_tft.println("Open browser:");
    g_tft.setTextColor(TFT_WHITE, TFT_BLACK);
    g_tft.println(WiFi.localIP().toString());
}

void redraw() {
    if (hasFrame) pushFrameToDisplay();
    else drawIdleScreen();
}

void saveFrameToFlash() {
    File f = LittleFS.open(FRAME_PATH, "w");
    if (!f) return;
    f.write(frameBuf, FRAME_BYTES);
    f.close();
}

bool loadFrameFromFlash() {
    File f = LittleFS.open(FRAME_PATH, "r");
    if (!f || f.size() != FRAME_BYTES) return false;
    f.read(frameBuf, FRAME_BYTES);
    f.close();
    return true;
}

}  // namespace

namespace ScreenApp {

AsyncWebServer& server() { return g_server; }
TFT_eSPI& tft() { return g_tft; }

void saveWifiNetwork(const char* ssid, const char* pass) {
    wm_saveCred(String(ssid), String(pass));   // upsert into the NVS "wifi"/"nets" list
}

void begin() {
    LittleFS.begin(true);   // true = format if mount fails

    g_tft.init();
    g_tft.setRotation(0);
    // Frames arrive as little-endian RGB565 (browser + MCP server); the panel
    // wants MSB first, so let pushImage swap each pixel's bytes.
    g_tft.setSwapBytes(true);

    // Color test — red / green / blue flash confirms display is alive
    g_tft.fillScreen(TFT_RED);   delay(500);
    g_tft.fillScreen(TFT_GREEN); delay(500);
    g_tft.fillScreen(TFT_BLUE);  delay(500);
    g_tft.fillScreen(TFT_BLACK);

    g_tft.setTextColor(TFT_WHITE, TFT_BLACK);
    g_tft.setTextSize(1);
    g_tft.setCursor(8, 55);
    g_tft.print("WiFi...");

    // Tries known networks; if none connect it starts the AP setup portal and returns WITHOUT
    // blocking, so the rest of boot (BLE, USB drive, …) still comes up with no WiFi.
    bool wifiUp = wifiConnect(g_server, g_tft);
    if (wifiUp) Serial.printf("[WiFi] Connected: %s\n", WiFi.localIP().toString().c_str());
    else        Serial.println("[WiFi] No WiFi — up in portal mode (configure at http://192.168.4.1)");

    hasFrame = loadFrameFromFlash();
    LittleFS.remove(ANIM_TMP);       // an upload cut off by a reset
    if (!startAnim()) redraw();      // an animation, if one was uploaded, wins over the frame

    g_server.on("/", HTTP_GET, [](AsyncWebServerRequest* req) {
        req->send_P(200, "text/html", INDEX_HTML);
    });

    g_server.on("/frame", HTTP_GET, [](AsyncWebServerRequest* req) {
        req->send(LittleFS, FRAME_PATH, "application/octet-stream");
    });

    // GET /anim: {"playing":bool,"frames":n,"bytes":size,"free":bytes an upload may use}
    g_server.on("/anim", HTTP_GET, [](AsyncWebServerRequest* req) {
        size_t animBytes = 0;
        if (File f = LittleFS.open(ANIM_PATH, "r")) { animBytes = f.size(); f.close(); }
        size_t freeBytes = LittleFS.totalBytes() - LittleFS.usedBytes() + animBytes;
        freeBytes = freeBytes > ANIM_FS_SLACK ? freeBytes - ANIM_FS_SLACK : 0;
        char json[112];
        snprintf(json, sizeof json, "{\"playing\":%s,\"frames\":%u,\"bytes\":%u,\"free\":%u}",
                 animPlaying ? "true" : "false", animPlaying ? animFrames : 0,
                 (unsigned)animBytes, (unsigned)freeBytes);
        req->send(200, "application/json", json);
    });

    g_server.on("/anim", HTTP_DELETE, [](AsyncWebServerRequest* req) {
        animDeleteReq = true;
        req->send(200, "text/plain", "stopped");
    });

    // POST /anim: raw TQA1 file as the body. Replaces the current animation; 200 once stored
    // (check GET /anim for "playing"), 400 not a TQA1 file, 507 doesn't fit.
    g_server.on("/anim", HTTP_POST,
        [](AsyncWebServerRequest* req) {
            int st = upStatus;
            req->send(st ? st : 200, "text/plain",
                      st == 400 ? "not a TQA1 animation" : st == 507 ? "too big for flash" :
                      st ? "upload failed" : "stored");
        },
        nullptr,
        [](AsyncWebServerRequest* req, uint8_t* data, size_t len, size_t index, size_t total) {
            if (index == 0) {
                upStatus = 0;
                if (total < ANIM_HDR || len < 4 || memcmp(data, "TQA1", 4) != 0) { upStatus = 400; return; }
                // Let the loop task close and delete the playing animation, to free its space.
                upAck = false;
                upStarting = true;
                for (int i = 0; i < 150 && !upAck; i++) vTaskDelay(pdMS_TO_TICKS(10));
                upStarting = false;
                size_t freeBytes = LittleFS.totalBytes() - LittleFS.usedBytes();
                if (total + ANIM_FS_SLACK > freeBytes) { upStatus = 507; return; }
                upFile = LittleFS.open(ANIM_TMP, "w");
                if (!upFile) { upStatus = 500; return; }
            }
            if (upStatus) return;
            if (upFile.write(data, len) != len) {
                upStatus = 507;
                upFile.close();
                LittleFS.remove(ANIM_TMP);
                return;
            }
            if (index + len == total) {
                upFile.close();
                upDone = true;
            }
        }
    );

    g_server.on("/frame", HTTP_POST,
        [](AsyncWebServerRequest* req) { req->send(200); },
        nullptr,
        [](AsyncWebServerRequest* req, uint8_t* data, size_t len, size_t index, size_t total) {
            if (total != FRAME_BYTES) return;
            if (index + len <= FRAME_BYTES) memcpy(rxBuf + index, data, len);
            if (index + len == total) frameReady = true;
        }
    );
}

void startServer() {
    g_server.begin();
    Serial.println("[HTTP] Server started");
}

static const uint32_t SAVE_DELAY_MS = 2000;   // see loop()
static uint32_t saveAt = 0;                  // millis() when to save the frame, 0 = nothing due

void loop() {
    if (upStarting && !upAck) {
        stopAnim();
        LittleFS.remove(ANIM_PATH);
        upAck = true;
    }
    if (upDone) {
        upDone = false;
        LittleFS.remove(ANIM_PATH);
        LittleFS.rename(ANIM_TMP, ANIM_PATH);
        toastUntil = 0;
        if (!startAnim()) LittleFS.remove(ANIM_PATH);
    }
    if (animDeleteReq) {
        animDeleteReq = false;
        stopAnim();
        LittleFS.remove(ANIM_PATH);
        redraw();
    }
    if (frameReady) {
        frameReady = false;
        if (animPlaying || LittleFS.exists(ANIM_PATH)) {   // a still frame replaces the animation
            stopAnim();
            LittleFS.remove(ANIM_PATH);
        }
        memcpy(frameBuf, rxBuf, FRAME_BYTES);
        hasFrame = true;
        toastUntil = 0;
        pushFrameToDisplay();
        // Save once frames stop coming: an animation streams many per second, and writing
        // each one would wear out the flash.
        saveAt = millis() + SAVE_DELAY_MS;
        if (saveAt == 0) saveAt = 1;
    }
    if (saveAt && (int32_t)(millis() - saveAt) >= 0) {
        saveAt = 0;
        saveFrameToFlash();
    }
    if (animPlaying && (int32_t)(millis() - animNext) >= 0) playNextFrame();
    if (toastUntil && (int32_t)(millis() - toastUntil) >= 0) {
        toastUntil = 0;
        redraw();
    }
}

void showToast(const char* text, uint16_t color, uint32_t ms) {
    g_tft.fillRect(0, TOAST_Y, DISP_W, TOAST_H, TFT_BLACK);
    g_tft.setTextSize(1);
    g_tft.setTextColor(color, TFT_BLACK);
    g_tft.setTextDatum(MC_DATUM);
    g_tft.drawString(text, DISP_W / 2, TOAST_Y + TOAST_H / 2);
    g_tft.setTextDatum(TL_DATUM);
    toastUntil = millis() + (ms ? ms : 1);
}

}  // namespace ScreenApp
