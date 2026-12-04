// T-QT Pro Wi-Fi canvas. All functionality lives in lib/ScreenApp so other firmwares
// (e.g. the tqt-hid combined build) can reuse it.
#include <Arduino.h>
#include <ScreenApp.h>

void setup() {
    Serial.begin(115200);
    delay(300);
    ScreenApp::begin();
    ScreenApp::startServer();
}

void loop() {
    ScreenApp::loop();
    delay(5);
}
