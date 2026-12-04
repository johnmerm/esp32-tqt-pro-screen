#pragma once
// T-QT Pro Wi-Fi canvas: display, Wi-Fi (saved network → wifi_credentials.h → setup portal),
// web UI and the /frame API. Used by this project's src/main.cpp and by combined firmwares
// (e.g. tqt-hid), which can add their own routes before startServer().
//
// Threading: web handlers only fill buffers and set flags; all display and flash writes
// happen in ScreenApp::loop(), so call it from loop() and draw only from the loop task.

#include <Arduino.h>
#include <ESPAsyncWebServer.h>
#include <TFT_eSPI.h>

namespace ScreenApp {

// Mounts LittleFS, initialises the display, connects to Wi-Fi (blocks in the setup portal if no
// network works; the portal restarts the board once configured), restores the last frame and
// registers GET /, GET /frame, POST /frame and the animation routes (GET/POST/DELETE /anim:
// looping JPEG-frame animations stored in flash, see ScreenApp.cpp). Does not start the
// server. Serial must be begun.
void begin();

// Starts the HTTP server. Call after registering any extra routes on server().
void startServer();

// Applies uploaded frames (saved to flash once they stop coming), plays the animation and
// expires toasts. Call every loop(); keep loop() iterations short so animations stay smooth.
void loop();

AsyncWebServer& server();
TFT_eSPI& tft();

// Shows a one-line message in a band at the bottom of the screen for `ms` milliseconds, then
// redraws the current frame. Call from the loop task only.
void showToast(const char* text, uint16_t color = TFT_WHITE, uint32_t ms = 1500);

}  // namespace ScreenApp
