#include "ScreenApp.h"

#include <WiFi.h>
#include <SPI.h>
#include <LittleFS.h>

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
    g_tft.pushImage(0, 0, DISP_W, DISP_H, (uint16_t*)frameBuf);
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

    wifiConnect(g_server, g_tft);   // scans, tries known networks, portal if none work
    Serial.printf("[WiFi] Connected: %s\n", WiFi.localIP().toString().c_str());

    hasFrame = loadFrameFromFlash();
    redraw();

    g_server.on("/", HTTP_GET, [](AsyncWebServerRequest* req) {
        req->send_P(200, "text/html", INDEX_HTML);
    });

    g_server.on("/frame", HTTP_GET, [](AsyncWebServerRequest* req) {
        req->send(LittleFS, FRAME_PATH, "application/octet-stream");
    });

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

void loop() {
    if (frameReady) {
        frameReady = false;
        memcpy(frameBuf, rxBuf, FRAME_BYTES);
        hasFrame = true;
        toastUntil = 0;
        pushFrameToDisplay();
        saveFrameToFlash();
    }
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
