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

// Logika 2: conversionFactor = 0.325 (dipakai untuk PEF/LED seperti sebelumnya)
float conversionFactor = 0.325;

// ---- Kalibrasi spirometri klinis -------------------------------------------
// VOLUME_SCALE mengubah akumulasi volume internal firmware (mL) menjadi liter.
// Nilai default 0.001 = 1000 mL -> 1 L. Kalibrasi ulang dengan spirometer
// referensi bila ingin angka absolut FVC/FEV1 yang akurat.
float volumeScale = 0.001;

// Sampel direkam tiap 200 ms. 80 sampel = maksimal ~16 detik per tiupan,
// melebihi batas 15 detik manuver ATS/ERS untuk orang dewasa.
const int MAX_SAMPLES = 80;
const unsigned long SAMPLE_INTERVAL_MS = 200;

struct BlowSample {
  unsigned long t;
  float flow;
  float volume;
};

BlowSample samples[MAX_SAMPLES];
int sampleCount = 0;
unsigned long blowStartMs = 0;
unsigned long lastSampleAt = 0;
float fev1VolumeInternal = 0.0;
bool fev1Captured = false;
// Volume yang terkumpul sejak sampel terakhir (dipakai bila loop terlambat).
float pendingVolumeML = 0.0;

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
  // ESP8266 HTTPClient tidak menyediakan setConnectTimeout(); setTimeout()
  // sudah mencakup batas koneksi dan baca respons untuk board ini.
  http.setTimeout(HTTP_TIMEOUT_MS);
  http.setReuse(false);

  if (!http.begin(client, url)) return -1;

  http.addHeader("Content-Type", "application/json");
  int code = http.POST(jsonPayload);

  http.end();
  return code;
}

// Bangun array sampel kurva: t = ms sejak awal tiupan, f = aliran, v = volume (L).
String buildSamplesJson() {
  String out = "[";
  for (int i = 0; i < sampleCount; i++) {
    if (i > 0) out += ",";
    out += "{\"t\":" + String(samples[i].t) +
           ",\"f\":" + String(samples[i].flow, 1) +
           ",\"v\":" + String(samples[i].volume, 3) + "}";
  }
  out += "]";
  return out;
}

// Kirim data puncak + zona + spirometri klinis ke backend.
// Field lama (pressure/status) tetap dikirim supaya firmware lama dan
// dashboard lama tidak berubah perilakunya.
void sendDataToWeb(float pressure, String status, float fvc = 0.0, float fev1 = 0.0,
                   float ratio = 0.0, unsigned long durationMs = 0) {
  String jsonPayload = "{\"device_id\":\"" + String(DEVICE_ID) +
                       "\",\"pressure\":" + String(pressure) +
                       ",\"status\":\"" + status + "\"" +
                       ",\"fvc\":" + String(fvc, 3) +
                       ",\"fev1\":" + String(fev1, 3) +
                       ",\"fev1_fvc_ratio\":" + String(ratio, 3) +
                       ",\"duration_ms\":" + String(durationMs) +
                       ",\"samples\":" + buildSamplesJson() + "}";

  int httpResponseCode = postJson(serverUrl, jsonPayload);

  if (httpResponseCode > 0) {
    Serial.print("Data Tiupan Terkirim. Respon Server: ");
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
// Tampilan LCD — teks lebih bersih + animasi ringan
// ============================================================================

// Delapan karakter bar (1/8 sampai 8/8) untuk indicator level tiupan.
byte barChars[8][8] = {
  {0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1F},
  {0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1F, 0x1F},
  {0x00, 0x00, 0x00, 0x00, 0x00, 0x1F, 0x1F, 0x1F},
  {0x00, 0x00, 0x00, 0x00, 0x1F, 0x1F, 0x1F, 0x1F},
  {0x00, 0x00, 0x00, 0x1F, 0x1F, 0x1F, 0x1F, 0x1F},
  {0x00, 0x00, 0x1F, 0x1F, 0x1F, 0x1F, 0x1F, 0x1F},
  {0x00, 0x1F, 0x1F, 0x1F, 0x1F, 0x1F, 0x1F, 0x1F},
  {0x1F, 0x1F, 0x1F, 0x1F, 0x1F, 0x1F, 0x1F, 0x1F},
};

unsigned long lastIdleAnim = 0;
bool showingResult = false;

/** Tulis satu baris dan hapus sisa karakter lama. */
void tulisBaris(int baris, String teks) {
  lcd.setCursor(0, baris);
  lcd.print(teks);
  for (int i = teks.length(); i < 16; i++) lcd.print(' ');
}

/** Splash singkat saat board menyala. */
void lcdSplash() {
  tulisBaris(0, " BreatheSync ");
  for (int i = 0; i < 16; i++) {
    lcd.setCursor(i, 1);
    lcd.write((byte)7);
    delay(45);
  }
  tulisBaris(1, "Smart Spirometry");
  delay(650);
}

/** Animasi indikator WiFi saat menunggu koneksi. */
void lcdAnimasiWifi(int langkah) {
  lcd.setCursor(0, 1);
  lcd.print("WiFi ");
  lcd.write((byte)(langkah % 8));
  for (int i = 0; i < 10; i++) lcd.print(' ');
}

/** Layar standby dengan panah yang bergerak pelan. */
void lcdIdleAnim() {
  static int pos = 0;
  pos = (pos + 1) % 5;
  String panah = "Tiup";
  for (int i = 0; i < pos; i++) panah += ' ';
  panah += '>';
  tulisBaris(0, "Siap mengukur ");
  tulisBaris(1, panah);
}

/** Layar saat meniup: angka PEF + bar level. */
void lcdMeniup(float peak) {
  int level = (int)constrain(peak / 125.0f, 1.0f, 8.0f);
  tulisBaris(0, "Meniup");
  lcd.setCursor(7, 0);
  for (int i = 0; i < 8; i++) {
    lcd.write((byte)(i < level ? 7 : ' '));
  }
  tulisBaris(1, "PEF " + String((int)peak) + " L/m");
}

void lcdShowWifi(bool connected) {
  tulisBaris(0, connected ? "WiFi TERHUBUNG" : "WiFi TERPUTUS");
  tulisBaris(1, "Siap mengukur ");
  showingResult = false;
  lastIdleAnim = 0;
}

void matikanSemuaLed() {
  digitalWrite(redLedPin, LOW);
  digitalWrite(yellowLedPin, LOW);
  digitalWrite(greenLedPin, LOW);
}

void setLed(int pin, bool nyala) {
  digitalWrite(pin, nyala ? HIGH : LOW);
}

// Kembalikan semua state manuver ke kondisi awal.
void resetBlow() {
  isBlowing = false;
  currentVolumeML = 0.0;
  peakPressure = 0.0;
  sampleCount = 0;
  blowStartMs = 0;
  lastSampleAt = 0;
  fev1VolumeInternal = 0.0;
  fev1Captured = false;
  pendingVolumeML = 0.0;
  showingResult = false;
  noInterrupts();
  pulseCount = 0;
  interrupts();
}

// Simpan satu titik kurva. dt dalam ms; 1 mL/ms = 1 L/detik.
// FEV1 diambil dari volume kumulatif tepat pada detik ke-1.
void recordSample(unsigned long now, float volumeDeltaML) {
  if (!isBlowing || sampleCount >= MAX_SAMPLES) return;
  if (sampleCount > 0 && now - lastSampleAt < SAMPLE_INTERVAL_MS) return;

  unsigned long dt = sampleCount == 0
    ? SAMPLE_INTERVAL_MS
    : max(1UL, now - lastSampleAt);
  unsigned long elapsed = now - blowStartMs;

  samples[sampleCount].t = elapsed;
  samples[sampleCount].flow = volumeDeltaML / (float)dt;  // L/detik
  samples[sampleCount].volume = currentVolumeML * volumeScale;  // liter
  sampleCount++;
  lastSampleAt = now;
  pendingVolumeML = 0.0;

  // FEV1: interpolasi linear antar dua sampel yang mengapit 1000 ms
  // supaya tidak terikat pada grid 200 ms.
  if (!fev1Captured && elapsed >= 1000UL) {
    if (sampleCount >= 2) {
      unsigned long prevT = samples[sampleCount - 2].t;
      float prevV = samples[sampleCount - 2].volume;
      float curV = samples[sampleCount - 1].volume;
      if (prevT < 1000UL && elapsed > prevT) {
        float frac = (1000.0f - (float)prevT) / (float)(elapsed - prevT);
        fev1VolumeInternal = (prevV + frac * (curV - prevV)) / volumeScale;
        fev1Captured = true;
      }
    }
    if (!fev1Captured) {
      fev1VolumeInternal = currentVolumeML;
      fev1Captured = true;
    }
  }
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
  for (byte i = 0; i < 8; i++) lcd.createChar(i, barChars[i]);
  lcdSplash();
  tulisBaris(0, "Menghubungkan");

  WiFi.begin(ssid, pass);
  WiFi.setAutoReconnect(true);

  unsigned long mulai = millis();
  int langkah = 0;
  while (WiFi.status() != WL_CONNECTED && millis() - mulai < 20000) {
    delay(250);
    langkah++;
    lcdAnimasiWifi(langkah);
    if (langkah % 2 == 0) Serial.print(".");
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
    resetBlow();
    matikanSemuaLed();
    lcdShowWifi(WiFi.status() == WL_CONNECTED);
    delay(50);
  }

  // ---- Reconnect Wi-Fi otomatis ----------------------------------------
  if (WiFi.status() != WL_CONNECTED) {
    static unsigned long lastReconnect = 0;
    if (millis() - lastReconnect > 5000) {
      lastReconnect = millis();
      tulisBaris(0, "WiFi terputus ");
      tulisBaris(1, "Mencari ulang...");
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

  // ---- Animasi standby (tidak mengganggu manuver) -----------------------
  if (!isBlowing && !showingResult && millis() - lastIdleAnim >= 500) {
    lastIdleAnim = millis();
    lcdIdleAnim();
  }

  // ---- Hitung pulsa dalam periode aman ----------------------------------
  noInterrupts();
  unsigned long pulses = pulseCount;
  pulseCount = 0;
  interrupts();

  unsigned long nowMs = millis();

  // Filter inersia
  if (pulses > minPulseThreshold) {
    if (!isBlowing) {
      // Awal manuver baru: mulai timestamp dan kosongkan buffer kurva.
      blowStartMs = nowMs;
      lastSampleAt = 0;
      sampleCount = 0;
      fev1VolumeInternal = 0.0;
      fev1Captured = false;
      pendingVolumeML = 0.0;
    }
    lastPulseTime = nowMs;
    isBlowing = true;

    float flowRate = pulses / calibrationFactor;
    float flowML = (flowRate / 60.0) * 1000.0;
    currentVolumeML += flowML;
    pendingVolumeML += flowML;
    recordSample(nowMs, pendingVolumeML);

    float calculatedPressure = currentVolumeML * conversionFactor;
    if (calculatedPressure < 0.0) calculatedPressure = 0.0;

    if (calculatedPressure > peakPressure) {
      peakPressure = calculatedPressure;
    }

    lcdMeniup(peakPressure);
  } else if (isBlowing) {
    // Ekor tiupan: tetap rekam aliran nol agar kurva volume-time dan
    // flow-volume loop ditutup sampai benar-benar berhenti.
    recordSample(nowMs, pendingVolumeML);
  }

  // ---- Deteksi tiupan berhenti (timeout 1.5 detik) ----------------------
  if (isBlowing && (nowMs - lastPulseTime > blowTimeout)) {
    isBlowing = false;

    unsigned long durationMs = nowMs - blowStartMs;
    float fvcL = currentVolumeML * volumeScale;
    float fev1L = fev1VolumeInternal * volumeScale;
    float ratio = fvcL > 0.0 ? fev1L / fvcL : 0.0;

    String zoneStatus = "";
    String pesanLcd = "";

    if (peakPressure < 500) {
      setLed(redLedPin, true);
      setLed(yellowLedPin, false);
      setLed(greenLedPin, false);
      zoneStatus = "Zona Merah";
      pesanLcd = "Segera ke dokter";
    } else if (peakPressure < 800) {
      setLed(redLedPin, false);
      setLed(yellowLedPin, true);
      setLed(greenLedPin, false);
      zoneStatus = "Zona Kuning";
      pesanLcd = "Perlu perhatian";
    } else {
      setLed(redLedPin, false);
      setLed(yellowLedPin, false);
      setLed(greenLedPin, true);
      zoneStatus = "Zona Hijau";
      pesanLcd = "Aliran udara OK";
    }
    showingResult = true;
    tulisBaris(0, "HASIL " + zoneStatus.substring(5));

    // Kirim data valid ke backend Vercel.
    // Field lama pressure/status tetap ada; field klinis boleh nol bila
    // tiupan lebih pendek dari 1 detik (FEV1 belum sempat terekam).
    if (peakPressure > 0) {
      sendDataToWeb(peakPressure, zoneStatus, fvcL, fev1L, ratio, durationMs);
    }

    // ===== JEDA 5 DETIK: angka dan pesan bergantian (animasi halus) =====
    for (int i = 0; i < 10; i++) {
      if (i % 2 == 0) tulisBaris(1, "PEF " + String((int)peakPressure) + " L/m");
      else tulisBaris(1, pesanLcd);
      delay(500);
    }

    // Reset LED ke kondisi mati
    matikanSemuaLed();
    resetBlow();

    lcdShowWifi(true);
  }

  delay(200);
}
