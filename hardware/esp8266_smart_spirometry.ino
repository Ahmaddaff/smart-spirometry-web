/* ============================================================================
 * Smart Spirometry — Firmware ESP8266 (NodeMCU ESP-12E)
 * ----------------------------------------------------------------------------
 * Perubahan dari kode asli:
 *   1. Heartbeat berkala ke POST /api/device/heartbeat supaya indikator
 *      "Device: ON / OFF" di dashboard selalu mengikuti kondisi perangkat.
 *   2. Status koneksi Wi-Fi ditampilkan di LCD (menuhindari laptop).
 *   3. Skema LED zona tetap: Merah (D8) / Kuning (D7) / Hijau (D6).
 *   4. Tombol D3 (FLASH) untuk mengulang reset tampilan tanpa power-cycle.
 *
 * WAJIB baca: ganti SSID, PASS, dan DEVICE_ID di bawah dengan milik Anda.
 * Repo ini publik, jadi kredensial Wi-Fi sengaja dikosongkan sebagai placeholder.
 * Jangan pernah commit password Wi-Fi asli ke dalam repository.
 * Pastikan Arduino IDE sudah meng-install board "ESP8266 Generic ESP8266 Module".
 * ==========================================================================*/

#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <ESP8266WebServer.h>   // tidak dipakai, tapi aman dihapus bila error kompilasi
#include <WiFiClientSecure.h>

// ============================ Wi-Fi Credentials ==============================
char ssid[] = "GANTI_DENGAN_NAMA_WIFI_ANDA";
char pass[] = "GANTI_DENGAN_PASSWORD_WIFI_ANDA";

// ============================ Server Vercel ==================================
const char* serverUrl        = "https://smart-spirometry-web.vercel.app/api/data";
const char* heartbeatUrl     = "https://smart-spirometry-web.vercel.app/api/device/heartbeat";
const char* DEVICE_ID        = "SPIRO-01";

// ============================ Konfigurasi Pin ================================
const int redLedPin      = D8;
const int yellowLedPin   = D7;
const int greenLedPin    = D6;
const int flowSensorPin  = D5;
const int buttonPin      = D3;   // FLASH pada NodeMCU, aktif LOW

// ============================ Parameter Tiang ================================
volatile unsigned long pulseCount = 0;
float calibrationFactor = 4.5;

// Logika 2: conversionFactor = 0.325
float conversionFactor = 0.325;

// ============================ Penanganan Inersia & Peak Flow ===============
unsigned long lastPulseTime = 0;
bool isBlowing = false;
float peakPressure = 0.0;
float currentVolumeML = 0.0;

// Parameter filter inersia
const unsigned long blowTimeout = 1500;  // Timeout 1.5 detik
const int minPulseThreshold = 2;         // Filter pulsa inersia sisa

// ============================ Jadwal Heartbeat ===============================
// Server menganggap perangkat ONLINE bila heartbeat diterima dalam 20 detik.
// Kirim tiap 8 detik => ada margin 12 detik bila satu request gagal.
const unsigned long HEARTBEAT_INTERVAL = 8000UL;
unsigned long lastHeartbeat = 0;

// Anti-hang: URL eksternal di Vercel bisa lambat. Batasi waktu respons HTTP.
const unsigned long HTTP_TIMEOUT_MS = 6000;

LiquidCrystal_I2C lcd(0x27, 16, 2);

void ICACHE_RAM_ATTR pulseCounter() {
  pulseCount++;
}

// ============================================================================
// Helper HTTP
// ============================================================================

// Kirim POST JSON dan kembalikan kode status HTTP (-1 bila gagal/time-out).
int postJson(const char* url, const String& jsonPayload) {
  if (WiFi.status() != WL_CONNECTED) return -1;

  WiFiClientSecure client;
  client.setInsecure();
  client.setTimeout(HTTP_TIMEOUT_MS / 1000);

  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  http.setConnectTimeout(HTTP_TIMEOUT_MS);
  http.setReuse(false);

  if (!http.begin(client, url)) return -1;

  http.addHeader("Content-Type", "application/json");
  int code = http.POST(jsonPayload);

  http.end();
  return code;
}

// Kirim data puncak + zona hasil ke backend.
void sendDataToWeb(float pressure, String status) {
  String jsonPayload = "{\"device_id\":\"" + String(DEVICE_ID) +
                       "\",\"pressure\":" + String(pressure) +
                       ",\"status\":\"" + status + "\"}";

  int httpResponseCode = postJson(serverUrl, jsonPayload);

  if (httpResponseCode > 0) {
    Serial.print("Data Puncak Terkirim. Respon Server: ");
    Serial.println(httpResponseCode);
  } else {
    Serial.print("Gagal kirim data: ");
    Serial.println(httpResponseCode);
  }
}

// Heartbeat ringan: hanya menandai perangkat masih hidup/terhubung.
void sendHeartbeat() {
  String jsonPayload = "{\"device_id\":\"" + String(DEVICE_ID) + "\"}";

  int code = postJson(heartbeatUrl, jsonPayload);

  if (code > 0) {
    Serial.print("[HB] heartbeat ok: ");
    Serial.println(code);
  } else {
    Serial.print("[HB] heartbeat gagal: ");
    Serial.println(code);
  }
}

// ============================================================================
// Tampilan LCD
// ============================================================================

void lcdShowWifi(bool connected) {
  lcd.setCursor(0, 0);
  lcd.print(connected ? "WiFi OK  " : "WiFi ERR ");
  lcd.setCursor(0, 1);
  lcd.print("Siap Ditiup... ");
}

void matikanSemuaLed() {
  digitalWrite(redLedPin, LOW);
  digitalWrite(yellowLedPin, LOW);
  digitalWrite(greenLedPin, LOW);
}

void setLed(int pin, bool nyala) {
  digitalWrite(pin, nyala ? HIGH : LOW);
}

// ============================================================================
// Setup
// ============================================================================

void setup() {
  Serial.begin(115200);
  delay(200);

  pinMode(redLedPin, OUTPUT);
  pinMode(yellowLedPin, OUTPUT);
  pinMode(greenLedPin, OUTPUT);
  pinMode(flowSensorPin, INPUT_PULLUP);
  pinMode(buttonPin, INPUT_PULLUP);
  matikanSemuaLed();

  attachInterrupt(digitalPinToInterrupt(flowSensorPin), pulseCounter, RISING);

  lcd.init();
  lcd.begin(16, 2);
  lcd.backlight();
  lcd.setCursor(0, 0);
  lcd.print("Connecting WiFi");

  WiFi.begin(ssid, pass);
  WiFi.setAutoReconnect(true);

  unsigned long mulai = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - mulai < 20000) {
    delay(500);
    Serial.print(".");
  }

  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\nWiFi Connected!");
    Serial.print("IP: ");
    Serial.println(WiFi.localIP());
  } else {
    Serial.println("\nGagal konek WiFi, coba ulang...");
  }

  lcdShowWifi(WiFi.status() == WL_CONNECTED);

  // Kirim heartbeat pertama supaya dashboard langsung menampilkan ON.
  if (WiFi.status() == WL_CONNECTED) {
    sendHeartbeat();
    lastHeartbeat = millis();
  }
}

// ============================================================================
// Loop
// ============================================================================

void loop() {
  // ---- Tombol reset tampilan -------------------------------------------
  static unsigned long lastButtonPress = 0;
  if (digitalRead(buttonPin) == LOW && millis() - lastButtonPress > 1000) {
    lastButtonPress = millis();
    isBlowing = false;
    currentVolumeML = 0.0;
    peakPressure = 0.0;
    matikanSemuaLed();
    lcdShowWifi(WiFi.status() == WL_CONNECTED);
    delay(50);
  }

  // ---- Reconnect Wi-Fi otomatis ----------------------------------------
  if (WiFi.status() != WL_CONNECTED) {
    static unsigned long lastReconnect = 0;
    if (millis() - lastReconnect > 5000) {
      lastReconnect = millis();
      lcd.setCursor(0, 0);
      lcd.print("Reconnect WiFi ");
      WiFi.reconnect();
    }
    delay(200);
    return;
  }

  // ---- Heartbeat berkala ------------------------------------------------
  if (millis() - lastHeartbeat >= HEARTBEAT_INTERVAL) {
    lastHeartbeat = millis();
    sendHeartbeat();
  }

  // ---- Hitung pulsa dalam periode aman ----------------------------------
  noInterrupts();
  unsigned long pulses = pulseCount;
  pulseCount = 0;
  interrupts();

  // Filter inersia
  if (pulses > minPulseThreshold) {
    lastPulseTime = millis();
    isBlowing = true;

    float flowRate = pulses / calibrationFactor;
    float flowML = (flowRate / 60.0) * 1000.0;
    currentVolumeML += flowML;

    float calculatedPressure = currentVolumeML * conversionFactor;
    if (calculatedPressure < 0.0) calculatedPressure = 0.0;

    if (calculatedPressure > peakPressure) {
      peakPressure = calculatedPressure;
    }

    lcd.setCursor(0, 0);
    lcd.print("Meniup... ");
    lcd.setCursor(0, 1);
    lcd.print((int)peakPressure);
    lcd.print(" L/m ");
  }

  // ---- Deteksi tiupan berhenti (timeout 1.5 detik) ----------------------
  if (isBlowing && (millis() - lastPulseTime > blowTimeout)) {
    isBlowing = false;

    String zoneStatus = "";

    if (peakPressure < 500) {
      setLed(redLedPin, true);
      setLed(yellowLedPin, false);
      setLed(greenLedPin, false);
      lcd.setCursor(0, 0);
      lcd.print("Hasil: Merah ");
      zoneStatus = "Zona Merah";
    } else if (peakPressure < 800) {
      setLed(redLedPin, false);
      setLed(yellowLedPin, true);
      setLed(greenLedPin, false);
      lcd.setCursor(0, 0);
      lcd.print("Hasil: Kuning ");
      zoneStatus = "Zona Kuning";
    } else {
      setLed(redLedPin, false);
      setLed(yellowLedPin, false);
      setLed(greenLedPin, true);
      lcd.setCursor(0, 0);
      lcd.print("Hasil: Hijau ");
      zoneStatus = "Zona Hijau";
    }

    // Kirim data valid ke backend Vercel
    if (peakPressure > 0) {
      sendDataToWeb(peakPressure, zoneStatus);
    }

    // ===== JEDA 5 DETIK SEBELUM RESET TAMPILAN =====
    delay(5000);

    // Reset LED ke kondisi mati
    matikanSemuaLed();

    // Reset variabel & tampilan LCD ke standby
    currentVolumeML = 0.0;
    peakPressure = 0.0;

    lcdShowWifi(true);
  }

  delay(200);
}
