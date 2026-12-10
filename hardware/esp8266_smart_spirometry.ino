/* ============================================================================
 * Smart Spirometry — Firmware ESP8266 (NodeMCU ESP-12E)
 * ----------------------------------------------------------------------------
 * Fitur:
 *   1. Heartbeat berkala ke POST /api/device/heartbeat supaya indikator
 *      "Device: ON / OFF" di dashboard selalu mengikuti kondisi perangkat.
 *   2. Mengukur SEMUA angka sekaligus dalam satu tiupan:
 *      PEF, FVC, FEV1, rasio FEV1/FVC, durasi, dan kurva (volume-time +
 *      flow-volume loop) dari sensor aliran air.
 *   3. Kalibrasi sensor aliran berbasis PULSA PER LITER (PPL) + pengali PEF,
 *      bisa diatur lewat Serial Monitor dan tersimpan permanen di EEPROM.
 *   4. Status Wi-Fi dan hasil pengukuran ditampilkan di LCD I2C dengan
 *      animasi napas, transisi halus, dan jeda baca yang lebih lama.
 *   5. Skema LED zona tetap: Merah (D8) / Kuning (D7) / Hijau (D6).
 *   6. Tombol D3 (FLASH) untuk mengulang reset tampilan tanpa power-cycle.
 *
 * WAJIB baca: ganti SSID, PASS, dan DEVICE_ID di bawah dengan milik Anda.
 * Repo ini publik, jadi kredensial Wi-Fi sengaja dikosongkan sebagai placeholder.
 * Jangan pernah commit password Wi-Fi asli ke dalam repository.
 * ==========================================================================*/

#include <Wire.h>
#include <EEPROM.h>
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

// =============================================================================
// KALIBRASI SENSOR ALIRAN AIR (water-flow sensor, mis. YF-S201)
// -----------------------------------------------------------------------------
// PENTING: sensor ini dirancang untuk AIR, bukan udara. Udara jauh lebih ringan
// sehingga turbin berputar lebih lambat. Kalibrasi pabrik 450 pulsa/L (untuk
// air) hampir selalu membuat volume & PEF napas terbaca TERLALU RENDAH.
//
// Dua angka yang bisa disetel lewat Serial Monitor (115200 baud), tersimpan
// permanen di EEPROM:
//   PPL=<angka>   pulsa per liter. KECILKAN bila hasil terbaca kecil.
//   PEF=<angka>   pengali PEF. AIKLKAN bila zona masih merah padahal tiupan kuat.
//   CAL?         tampilkan kalibrasi + statistik tiupan terakhir
//   CALRESET     kembalikan ke nilai awal udara
//
// Nilai awal untuk UDARA sengaja lebih rendah dari spesifikasi air:
//   PPL  = 260 pulsa/L  (air 450 -> udara biasanya jauh di bawahnya)
//   PEF  = 1.55         (mengompensasi turbin yang under-read pada udara)
// Sesuaikan dengan hasil tiupan nyata Anda.
// =============================================================================
const int EEPROM_SIZE = 64;
const int EEPROM_MAGIC_ADDR = 0;
const int EEPROM_PPL_ADDR   = 4;   // float, 4 byte
const int EEPROM_PEF_ADDR   = 8;   // float, 4 byte
const byte EEPROM_MAGIC     = 0xA7;

float pulsesPerLiter = 260.0f;
float pefGain        = 1.55f;

// PEF adalah nilai relatif turunan volume terakumulasi supaya angka zona
// (500 / 800 L/menit) konsisten dengan firmware sebelumnya. Sensor aliran air
// tidak dirancang untuk puncak 600 L/menit napas manusia.
const float conversionFactor = 0.325f;

// Statistik tiupan terakhir untuk keperluan kalibrasi lewat Serial.
unsigned long lastBlowPulses = 0;
float lastBlowVolumeML = 0.0;
float lastBlowPeak = 0.0;
unsigned long lastBlowDurationMs = 0;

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
unsigned long lastFlowCalcMs = 0;
float fev1VolumeML = 0.0;
bool fev1Captured = false;
float pendingVolumeML = 0.0;

// ============================ Penanganan Inersia & Peak Flow ===============
volatile unsigned long pulseCount = 0;
unsigned long lastPulseTime = 0;
bool isBlowing = false;
float peakPressure = 0.0;
float currentVolumeML = 0.0;

const unsigned long blowTimeout = 1500;  // Timeout 1.5 detik
const int minPulseThreshold = 2;         // Filter pulsa inersia sisa

// ============================ Jadwal Heartbeat ===============================
const unsigned long HEARTBEAT_INTERVAL = 8000UL;
unsigned long lastHeartbeat = 0;

// Anti-hang: URL eksternal di Vercel bisa lambat. Batasi waktu respons HTTP.
const unsigned long HTTP_TIMEOUT_MS = 6000;

LiquidCrystal_I2C lcd(0x27, 16, 2);

void ICACHE_RAM_ATTR pulseCounter() {
  pulseCount++;
}

// ============================================================================
// Kalibrasi: baca/simpan EEPROM + perintah Serial Monitor
// ============================================================================

void simpanKalibrasi();  // prototype

void muatKalibrasi() {
  EEPROM.begin(EEPROM_SIZE);
  if (EEPROM.read(EEPROM_MAGIC_ADDR) == EEPROM_MAGIC) {
    EEPROM.get(EEPROM_PPL_ADDR, pulsesPerLiter);
    EEPROM.get(EEPROM_PEF_ADDR, pefGain);
    if (!isfinite(pulsesPerLiter) || pulsesPerLiter < 50.0f || pulsesPerLiter > 3000.0f) {
      pulsesPerLiter = 260.0f;
    }
    if (!isfinite(pefGain) || pefGain < 0.2f || pefGain > 8.0f) {
      pefGain = 1.55f;
    }
  } else {
    simpanKalibrasi();
  }
}

void simpanKalibrasi() {
  EEPROM.write(EEPROM_MAGIC_ADDR, EEPROM_MAGIC);
  EEPROM.put(EEPROM_PPL_ADDR, pulsesPerLiter);
  EEPROM.put(EEPROM_PEF_ADDR, pefGain);
  EEPROM.commit();
}

void tampilkanKalibrasi() {
  Serial.println("===== KALIBRASI SENSOR =====");
  Serial.print("PPL   = "); Serial.print(pulsesPerLiter, 1); Serial.println(" pulsa/L");
  Serial.print("PEF   = "); Serial.print(pefGain, 2); Serial.println(" (pengali)");
  Serial.println("--- Tiupan terakhir ---");
  Serial.print("Pulsa = "); Serial.println(lastBlowPulses);
  Serial.print("Volume = "); Serial.print(lastBlowVolumeML / 1000.0f, 3); Serial.println(" L");
  Serial.print("PEF = "); Serial.print(lastBlowPeak, 1); Serial.println(" L/m");
  Serial.print("Durasi = "); Serial.print(lastBlowDurationMs); Serial.println(" ms");
  Serial.println("---------------------------");
  Serial.println("Perintah: PPL=260 | PEF=1.55 | CAL? | CALRESET");
}

void prosesPerintah(String cmd) {
  cmd.trim();
  cmd.toUpperCase();

  if (cmd.startsWith("PPL=")) {
    float v = cmd.substring(4).toFloat();
    if (v >= 50.0f && v <= 3000.0f) {
      pulsesPerLiter = v;
      simpanKalibrasi();
      Serial.print("PPL disimpan: ");
    } else {
      Serial.print("PPL diabaikan (50-3000). ");
    }
    Serial.println(pulsesPerLiter, 1);
  } else if (cmd.startsWith("PEF=")) {
    float v = cmd.substring(4).toFloat();
    if (v >= 0.2f && v <= 8.0f) {
      pefGain = v;
      simpanKalibrasi();
      Serial.print("PEF gain disimpan: ");
    } else {
      Serial.print("PEF gain diabaikan (0.2-8). ");
    }
    Serial.println(pefGain, 2);
  } else if (cmd == "CAL?") {
    tampilkanKalibrasi();
  } else if (cmd == "CALRESET") {
    pulsesPerLiter = 260.0f;
    pefGain = 1.55f;
    simpanKalibrasi();
    Serial.println("Kalibrasi dikembalikan ke nilai awal udara.");
  }
}

void bacaPerintahSerial() {
  static String buffer = "";
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      buffer.trim();
      if (buffer.length()) prosesPerintah(buffer);
      buffer = "";
    } else {
      buffer += c;
      if (buffer.length() > 32) buffer = "";
    }
  }
}

// ============================================================================
// Helper HTTP
// ============================================================================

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

  if (http.begin(client, url)) {
    http.addHeader("Content-Type", "application/json");
    int code = http.POST(jsonPayload);
    http.end();
    return code;
  }
  return -1;
}

String buildSamplesJson() {
  String out = "[";
  for (int i = 0; i < sampleCount; i++) {
    if (i) out += ",";
    out += "{\"t\":" + String(samples[i].t);
    out += ",\"f\":" + String(samples[i].flow, 3);
    out += ",\"v\":" + String(samples[i].volume, 4) + "}";
  }
  out += "]";
  return out;
}

void sendDataToWeb(float pressure, String status, float fvc = 0.0, float fev1 = 0.0,
                   float ratio = 0.0, unsigned long durationMs = 0) {
  String jsonPayload = "{\"device_id\":\"" + String(DEVICE_ID) +
                       "\",\"pressure\":" + String(pressure, 2) +
                       ",\"status\":\"" + status + "\"" +
                       ",\"fvc\":" + String(fvc, 3) +
                       ",\"fev1\":" + String(fev1, 3) +
                       ",\"fev1_fvc_ratio\":" + String(ratio, 3) +
                       ",\"duration_ms\":" + String(durationMs) +
                       ",\"samples\":" + buildSamplesJson() + "}";
  postJson(serverUrl, jsonPayload);
}

void sendHeartbeat() {
  postJson(heartbeatUrl, "{\"device_id\":\"" + String(DEVICE_ID) + "\"}");
}

// ============================================================================
// LCD — kartu karakter, animasi, dan tampilan hasil
// =============================================================================

// 0..5 = batang naik, 6 = ikon jantung, 7 = ikon petir
byte barChars[6][8] = {
  {0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1F},
  {0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1F, 0x1F},
  {0x00, 0x00, 0x00, 0x00, 0x00, 0x1F, 0x1F, 0x1F},
  {0x00, 0x00, 0x00, 0x00, 0x1F, 0x1F, 0x1F, 0x1F},
  {0x00, 0x00, 0x1F, 0x1F, 0x1F, 0x1F, 0x1F, 0x1F},
  {0x1F, 0x1F, 0x1F, 0x1F, 0x1F, 0x1F, 0x1F, 0x1F},
};
byte heartChar[8] = {0x00, 0x0A, 0x1F, 0x1F, 0x1F, 0x0E, 0x04, 0x00};
byte boltChar[8]  = {0x01, 0x01, 0x03, 0x1F, 0x0E, 0x04, 0x04, 0x00};

unsigned long lastIdleAnim = 0;
bool showingResult = false;

// Data hasil yang dipertahankan selama tiga halaman tampilan.
String hasilZona = "";
String hasilPesan = "";
int hasilPef = 0;
float hasilFvc = 0.0;
float hasilFev1 = 0.0;
float hasilRatio = 0.0;
unsigned long hasilMulai = 0;
int hasilHalaman = -1;

const unsigned long HASIL_PER_HALAMAN_MS = 3200UL;  // lebih lama agar terbaca
const unsigned long HASIL_TOTAL_MS = HASIL_PER_HALAMAN_MS * 3;

/** Tulis satu baris dan hapus sisa karakter lama. */
void tulisBaris(int baris, String teks) {
  lcd.setCursor(0, baris);
  lcd.print(teks);
  for (int i = teks.length(); i < 16; i++) lcd.print(' ');
}

/** Efek mengetik + bar yang terisi saat board menyala. */
void lcdSplash() {
  lcd.clear();
  String judul = " BreatheSync ";
  for (int i = 1; i <= (int)judul.length(); i++) {
    tulisBaris(0, judul.substring(0, i));
    delay(45);
  }
  for (int i = 0; i < 16; i++) {
    lcd.setCursor(i, 1);
    lcd.write((byte)5);
    delay(35);
  }
  tulisBaris(1, "Smart Spirometry");
  delay(700);
  lcd.clear();
}

/** Spinner + bar saat menunggu Wi-Fi. */
void lcdAnimasiWifi(int langkah) {
  tulisBaris(0, "Menghubungkan");
  lcd.setCursor(0, 1);
  lcd.write((byte)((langkah % 2) ? 7 : 6));
  lcd.print(" WiFi ");
  int level = (langkah / 2) % 6;
  for (int i = 0; i < 9; i++) lcd.write((byte)(i <= level ? 5 : 0));
}

/** Animasi napas: batang naik-turun, jantung berdenyut, panah berjalan. */
void lcdIdleAnim() {
  static int pos = 0;
  pos = (pos + 1) % 14;
  tulisBaris(0, "Siap mengukur ");
  // Jantung "berdenyut": sesekali diganti spasi agar terlihat berkedip pelan.
  lcd.setCursor(14, 0);
  lcd.write((byte)((pos % 7 == 0) ? ' ' : 6));

  int level = (pos < 7) ? pos : (13 - pos);  // 0..6 naik lalu turun
  lcd.setCursor(0, 1);
  lcd.write((byte)7);
  lcd.print(" ");
  for (int i = 0; i < level; i++) lcd.write((byte)5);
  for (int i = level; i < 7; i++) lcd.print('.');
  lcd.setCursor(14, 1);
  lcd.print('>');
}

/** Saat meniup: level batang + PEF/Volume bergantian tiap ~2 detik. */
void lcdMeniup(float peak, float volume) {
  int level = (int)constrain(peak / 125.0f, 1.0f, 8.0f);
  tulisBaris(0, "Meniup ");
  lcd.setCursor(8, 0);
  for (int i = 0; i < 6; i++) {
    lcd.write((byte)(i < ((level * 6) / 8) ? 5 : 0));
  }

  static unsigned long lastToggle = 0;
  static bool showVolume = false;
  if (millis() - lastToggle > 2000UL) {
    lastToggle = millis();
    showVolume = !showVolume;
  }
  if (showVolume) {
    tulisBaris(1, "Volume " + String(volume, 2) + " L");
  } else {
    tulisBaris(1, "PEF " + String((int)peak) + " L/m");
  }
}

/** Simpan hasil dan mulai siklus tiga halaman. */
void lcdMulaiHasil(String zona, String pesan, int pef, float fvc, float fev1, float ratio) {
  hasilZona = zona;
  hasilPesan = pesan;
  hasilPef = pef;
  hasilFvc = fvc;
  hasilFev1 = fev1;
  hasilRatio = ratio;
  hasilMulai = millis();
  hasilHalaman = -1;
  showingResult = true;
  lcd.clear();
}

/** Tiga halaman hasil, masing-masing ±3,2 detik, dengan garis progres. */
void lcdAnimasiHasil(unsigned long now) {
  if (!showingResult) return;
  unsigned long elapsed = now - hasilMulai;
  int halaman = (int)(elapsed / HASIL_PER_HALAMAN_MS);
  if (halaman > 2) halaman = 2;

  if (halaman != hasilHalaman) {
    hasilHalaman = halaman;
    lcd.clear();
  }

  if (halaman == 0) {
    tulisBaris(0, "HASIL " + hasilZona);
    tulisBaris(1, "PEF " + String(hasilPef) + " L/m");
  } else if (halaman == 1) {
    tulisBaris(0, "FVC  " + String(hasilFvc, 2) + " L");
    tulisBaris(1, "FEV1 " + String(hasilFev1, 2) + " L");
  } else {
    tulisBaris(0, "RASIO " + String(hasilRatio * 100.0f, 0) + "%");
    tulisBaris(1, hasilPesan);
  }

  // Indikator halaman di pojok kanan atas (1/3, 2/3, 3/3).
  lcd.setCursor(15, 0);
  lcd.print((char)('1' + halaman));

  // Garis progres di pojok kanan bawah.
  unsigned long within = elapsed % HASIL_PER_HALAMAN_MS;
  int progres = (int)(within * 6UL / HASIL_PER_HALAMAN_MS);
  if (progres > 5) progres = 5;
  lcd.setCursor(15, 1);
  lcd.write((byte)progres);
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
  lastFlowCalcMs = 0;
  fev1VolumeML = 0.0;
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
  samples[sampleCount].volume = currentVolumeML / 1000.0f;  // liter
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
        fev1VolumeML = (prevV + frac * (curV - prevV)) * 1000.0f;
        fev1Captured = true;
      }
    }
    if (!fev1Captured) {
      fev1VolumeML = currentVolumeML;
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

  muatKalibrasi();
  Serial.println("\n=== Smart Spirometry ===");
  Serial.print("PPL="); Serial.print(pulsesPerLiter, 1);
  Serial.print("  PEF gain="); Serial.println(pefGain, 2);
  Serial.println("Perintah: PPL=<n>, PEF=<n>, CAL?, CALRESET");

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
  for (byte i = 0; i < 6; i++) lcd.createChar(i, barChars[i]);
  lcd.createChar(6, heartChar);
  lcd.createChar(7, boltChar);
  lcdSplash();
  tulisBaris(0, "Menghubungkan");

  WiFi.begin(ssid, pass);
  WiFi.setAutoReconnect(true);

  unsigned long mulai = millis();
  int langkah = 0;
  while (WiFi.status() != WL_CONNECTED && millis() - mulai < 20000) {
    delay(200);
    langkah++;
    lcdAnimasiWifi(langkah);
    if (langkah % 5 == 0) Serial.print(".");
  }

  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\nWiFi Connected!");
    Serial.print("IP: ");
    Serial.println(WiFi.localIP());
    Serial.print("Kalibrasi: PPL=");
    Serial.print(pulsesPerLiter, 1);
    Serial.print(" pulsa/L, PEF gain=");
    Serial.println(pefGain, 2);
  } else {
    Serial.println("\nGagal konek WiFi, coba ulang...");
  }

  lcdShowWifi(WiFi.status() == WL_CONNECTED);

  if (WiFi.status() == WL_CONNECTED) {
    sendHeartbeat();
    lastHeartbeat = millis();
  }
}

// ============================================================================
// Loop
// ============================================================================

void loop() {
  // ---- Perintah kalibrasi dari Serial Monitor --------------------------
  bacaPerintahSerial();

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

  unsigned long nowMs = millis();

  // ---- Halaman hasil: tiga layar, masing-masing dibaca dulu -------------
  if (showingResult) {
    lcdAnimasiHasil(nowMs);
    if (nowMs - hasilMulai >= HASIL_TOTAL_MS) {
      matikanSemuaLed();
      resetBlow();
      lcdShowWifi(true);
    }
    delay(120);
    return;
  }

  // ---- Animasi standby (tidak mengganggu manuver) -----------------------
  if (!isBlowing && nowMs - lastIdleAnim >= 450) {
    lastIdleAnim = nowMs;
    lcdIdleAnim();
  }

  // ---- Hitung pulsa dalam periode aman ----------------------------------
  noInterrupts();
  unsigned long pulses = pulseCount;
  pulseCount = 0;
  interrupts();

  // Kalibrasi volume: pulsa -> liter berdasarkan PULSES_PER_LITER.
  // dt diukur dari loop sebenarnya, jadi tidak bergantung pada delay tetap.
  float dtMs = (float)(nowMs - lastFlowCalcMs);
  if (dtMs <= 0.0f || dtMs > 2000.0f) dtMs = (float)SAMPLE_INTERVAL_MS;
  lastFlowCalcMs = nowMs;
  float volumeDeltaML = (pulses / pulsesPerLiter) * 1000.0f;

  // Filter inersia
  if (pulses > minPulseThreshold) {
    if (!isBlowing) {
      // Awal manuver baru: mulai timestamp dan kosongkan buffer kurva.
      blowStartMs = nowMs;
      lastSampleAt = 0;
      lastFlowCalcMs = nowMs;
      sampleCount = 0;
      fev1VolumeML = 0.0;
      fev1Captured = false;
      pendingVolumeML = 0.0;
      volumeDeltaML = 0.0;
    }
    lastPulseTime = nowMs;
    isBlowing = true;

    currentVolumeML += volumeDeltaML;
    pendingVolumeML += volumeDeltaML;
    recordSample(nowMs, pendingVolumeML);

    float calculatedPressure = currentVolumeML * conversionFactor * pefGain;
    if (calculatedPressure < 0.0) calculatedPressure = 0.0;
    if (calculatedPressure > peakPressure) peakPressure = calculatedPressure;

    lcdMeniup(peakPressure, currentVolumeML / 1000.0f);
  } else if (isBlowing) {
    // Ekor tiupan: tetap rekam aliran nol agar kurva volume-time dan
    // flow-volume loop ditutup sampai benar-benar berhenti.
    recordSample(nowMs, pendingVolumeML);
  }

  // ---- Deteksi tiupan berhenti (timeout 1.5 detik) ----------------------
  if (isBlowing && (nowMs - lastPulseTime > blowTimeout)) {
    isBlowing = false;

    unsigned long durationMs = nowMs - blowStartMs;
    float fvcL = currentVolumeML / 1000.0f;
    float fev1L = fev1VolumeML / 1000.0f;
    float ratio = fvcL > 0.0 ? fev1L / fvcL : 0.0;

    // Simpan statistik untuk kalibrasi via Serial Monitor.
    lastBlowPulses = (unsigned long)(currentVolumeML / 1000.0f * pulsesPerLiter);
    lastBlowVolumeML = currentVolumeML;
    lastBlowPeak = peakPressure;
    lastBlowDurationMs = durationMs;
    Serial.print("[TIUP] pulsa="); Serial.print(lastBlowPulses);
    Serial.print(" volume="); Serial.print(fvcL, 3); Serial.print(" L");
    Serial.print(" PEF="); Serial.print(peakPressure, 1);
    Serial.print(" L/m dur="); Serial.print(durationMs); Serial.println(" ms");

    String zoneStatus = "";
    String pesanLcd = "";
    String zonaPendek = "";

    if (peakPressure < 500) {
      setLed(redLedPin, true);
      zoneStatus = "Zona Merah";
      zonaPendek = "MERAH";
      pesanLcd = "Segera ke dokter";
    } else if (peakPressure < 800) {
      setLed(yellowLedPin, true);
      zoneStatus = "Zona Kuning";
      zonaPendek = "KUNING";
      pesanLcd = "Perlu perhatian";
    } else {
      setLed(greenLedPin, true);
      zoneStatus = "Zona Hijau";
      zonaPendek = "HIJAU";
      pesanLcd = "Aliran udara OK";
    }

    // Kirim SEMUA hasil sekaligus: PEF + FVC + FEV1 + rasio + kurva.
    if (peakPressure > 0) {
      sendDataToWeb(peakPressure, zoneStatus, fvcL, fev1L, ratio, durationMs);
    }

    // Tampilkan hasil dengan jeda lama (3 halaman x 3,2 detik).
    lcdMulaiHasil(zonaPendek, pesanLcd, (int)peakPressure, fvcL, fev1L, ratio);
  }

  delay(200);
}
