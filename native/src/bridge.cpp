// sony-bridge: a small, long-running process that keeps one camera connected through
// Sony's Camera Remote SDK and answers newline-delimited JSON requests on stdin.
//
//   request:  {"id": 1, "method": "get", "params": {"names": ["IsoSensitivity"]}}
//   response: {"id": 1, "result": {...}}  or  {"id": 1, "error": {"code": "...", "message": "...", "data": {...}}}
//   event:    {"event": "disconnected", ...}   (no id; sent when the camera state changes)
//
// Only JSON goes to stdout. Anything the SDK prints is redirected to stderr, which is also
// where the bridge writes its own logs.
#include <unistd.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <vector>

#include "CameraRemote_SDK.h"
#include "CrDebugString.h"
#include "CrDeviceProperty.h"
#include "IDeviceCallback.h"
#include "json.h"

namespace SDK = SCRSDK;
using json::Value;
using Clock = std::chrono::steady_clock;

// ---------------------------------------------------------------------------
// Output

static FILE* g_out = nullptr;
static std::mutex g_outMutex;

static void writeLine(const Value& v) {
    std::lock_guard<std::mutex> lock(g_outMutex);
    std::string s = v.dump();
    std::fwrite(s.data(), 1, s.size(), g_out);
    std::fputc('\n', g_out);
    std::fflush(g_out);
}

static void logLine(const std::string& msg) {
    std::fprintf(stderr, "[sony-bridge] %s\n", msg.c_str());
    std::fflush(stderr);
}

static std::string hex(uint64_t v) {
    char buf[24];
    std::snprintf(buf, sizeof buf, "0x%llx", static_cast<unsigned long long>(v));
    return buf;
}

// ---------------------------------------------------------------------------
// Errors

struct BridgeError {
    std::string code;
    std::string message;
    Value data;
};

[[noreturn]] static void fail(const std::string& code, const std::string& message, Value data = Value()) {
    throw BridgeError{code, message, std::move(data)};
}

static std::string sdkErrorText(SDK::CrError err) {
    return CrErrorString(err) + " (" + hex(err) + ")";
}

// ---------------------------------------------------------------------------
// Camera state shared with SDK callback threads

enum class ConnState { Idle, Connecting, Connected, Failed };

struct State {
    std::mutex m;
    std::condition_variable cv;
    bool sdkInitialized = false;
    ConnState conn = ConnState::Idle;
    SDK::CrDeviceHandle handle = 0;
    uint32_t lastError = 0;
    std::string model;
    std::string id;
    std::set<uint32_t> changedCodes;  // codes reported by OnPropertyChangedCodes since last cleared
};

static State S;

class Callback : public SDK::IDeviceCallback {
public:
    void OnConnected(SDK::DeviceConnectionVersioin) override {
        {
            std::lock_guard<std::mutex> lock(S.m);
            S.conn = ConnState::Connected;
        }
        S.cv.notify_all();
        Value ev = Value::object();
        ev.set("event", "connected").set("model", S.model).set("id", S.id);
        writeLine(ev);
    }

    void OnDisconnected(CrInt32u error) override {
        {
            std::lock_guard<std::mutex> lock(S.m);
            S.conn = ConnState::Idle;
        }
        S.cv.notify_all();
        Value ev = Value::object();
        ev.set("event", "disconnected").set("code", static_cast<int64_t>(error));
        if (error) ev.set("message", sdkErrorText(error));
        writeLine(ev);
    }

    void OnError(CrInt32u error) override {
        {
            std::lock_guard<std::mutex> lock(S.m);
            S.lastError = error;
            if (S.conn == ConnState::Connecting) S.conn = ConnState::Failed;
        }
        S.cv.notify_all();
        Value ev = Value::object();
        ev.set("event", "error").set("code", static_cast<int64_t>(error)).set("message", sdkErrorText(error));
        writeLine(ev);
    }

    void OnWarning(CrInt32u warning) override {
        Value ev = Value::object();
        ev.set("event", "warning").set("code", static_cast<int64_t>(warning)).set("message", CrErrorString(warning));
        writeLine(ev);
    }

    void OnPropertyChangedCodes(CrInt32u num, CrInt32u* codes) override {
        {
            std::lock_guard<std::mutex> lock(S.m);
            for (CrInt32u i = 0; i < num; ++i) S.changedCodes.insert(codes[i]);
        }
        S.cv.notify_all();
    }
};

static Callback g_callback;

// ---------------------------------------------------------------------------
// Helpers

static bool isConnected() {
    std::lock_guard<std::mutex> lock(S.m);
    return S.conn == ConnState::Connected;
}

static void requireConnected() {
    if (!isConnected()) fail("NOT_CONNECTED", "No camera is connected. Call connect first.");
}

static void ensureInit() {
    if (S.sdkInitialized) return;
    if (!SDK::Init()) fail("SDK_INIT_FAILED", "Sony Camera Remote SDK failed to initialize.");
    S.sdkInitialized = true;
}

static std::string utf16ToUtf8(const uint16_t* s, size_t len) {
    std::string out;
    for (size_t i = 0; i < len; ++i) {
        uint32_t c = s[i];
        if (c == 0) break;
        if (c < 0x80) out += static_cast<char>(c);
        else if (c < 0x800) { out += static_cast<char>(0xC0 | (c >> 6)); out += static_cast<char>(0x80 | (c & 0x3F)); }
        else { out += static_cast<char>(0xE0 | (c >> 12)); out += static_cast<char>(0x80 | ((c >> 6) & 0x3F)); out += static_cast<char>(0x80 | (c & 0x3F)); }
    }
    return out;
}

// Interpret a raw value according to its SDK data type (sign-extending signed types).
static int64_t typedValue(uint32_t dataType, uint64_t raw) {
    bool isSigned = (dataType & SDK::CrDataType_SignBit) != 0;
    switch (dataType & 0x0FFF) {
        case SDK::CrDataType_UInt8: return isSigned ? static_cast<int8_t>(raw) : static_cast<uint8_t>(raw);
        case SDK::CrDataType_UInt16: return isSigned ? static_cast<int16_t>(raw) : static_cast<uint16_t>(raw);
        case SDK::CrDataType_UInt32: return isSigned ? static_cast<int32_t>(raw) : static_cast<uint32_t>(raw);
        default: return static_cast<int64_t>(raw);
    }
}

static std::vector<int64_t> decodeValueList(uint32_t dataType, const uint8_t* buf, uint32_t size) {
    std::vector<int64_t> out;
    if (!buf || size == 0) return out;
    int len = 0;
    switch (dataType & 0x0FFF) {
        case SDK::CrDataType_UInt8: len = 1; break;
        case SDK::CrDataType_UInt16: len = 2; break;
        case SDK::CrDataType_UInt32: len = 4; break;
        case SDK::CrDataType_UInt64: len = 8; break;
        default: return out;
    }
    for (uint32_t off = 0; off + len <= size; off += len) {
        uint64_t raw = 0;
        std::memcpy(&raw, buf + off, len);  // little-endian host
        out.push_back(typedValue(dataType, raw));
    }
    return out;
}

static Value int64Array(const std::vector<int64_t>& v) {
    Value a = Value::array();
    for (int64_t x : v) a.push(Value(x));
    return a;
}

struct PropertySnapshot {
    bool available = false;
    uint32_t code = 0;
    uint32_t dataType = 0;
    bool getEnabled = false;
    bool setEnabled = false;
    int enableFlag = 0;
    int variableFlag = 0;
    bool isString = false;
    int64_t current = 0;
    std::string currentStr;
    std::vector<int64_t> values;
    std::vector<int64_t> setValues;
};

static PropertySnapshot snapshotFrom(const SDK::CrDeviceProperty& p) {
    PropertySnapshot snap;
    snap.code = p.GetCode();
    snap.available = true;
    snap.dataType = p.GetValueType();
    snap.getEnabled = p.IsGetEnableCurrentValue();
    snap.setEnabled = p.IsSetEnableCurrentValue();
    snap.enableFlag = p.GetPropertyEnableFlag();
    snap.variableFlag = p.GetPropertyVariableFlag();
    if (snap.dataType == SDK::CrDataType_STR) {
        snap.isString = true;
        uint16_t* s = p.GetCurrentStr();
        if (s && s[0] > 0) snap.currentStr = utf16ToUtf8(s + 1, s[0]);
    } else {
        snap.current = typedValue(snap.dataType, p.GetCurrentValue());
        snap.values = decodeValueList(snap.dataType, p.GetValues(), p.GetValueSize());
        snap.setValues = decodeValueList(snap.dataType, p.GetSetValues(), p.GetSetValueSize());
    }
    return snap;
}

static PropertySnapshot readProperty(uint32_t code) {
    PropertySnapshot snap;
    snap.code = code;
    SDK::CrDeviceProperty* list = nullptr;
    CrInt32 n = 0;
    CrInt32u c = code;
    SDK::CrError err = SDK::GetSelectDeviceProperties(S.handle, 1, &c, &list, &n);
    if (err) fail("SDK_ERROR", "GetSelectDeviceProperties failed: " + sdkErrorText(err));
    if (list && n >= 1) {
        snap = snapshotFrom(list[0]);
        snap.code = code;
    }
    if (list) SDK::ReleaseDeviceProperties(S.handle, list);
    return snap;
}

static Value snapshotToJson(const PropertySnapshot& s) {
    Value v = Value::object();
    v.set("name", CrDevicePropertyString(static_cast<SDK::CrDevicePropertyCode>(s.code)));
    v.set("code", static_cast<int64_t>(s.code));
    v.set("available", s.available);
    if (!s.available) return v;
    v.set("getEnabled", s.getEnabled);
    v.set("setEnabled", s.setEnabled);
    v.set("enableFlag", s.enableFlag);
    v.set("valueType", static_cast<int64_t>(s.dataType));
    bool isRange = (s.dataType & SDK::CrDataType_RangeBit) != 0;
    v.set("kind", s.isString ? "string" : isRange ? "range" : "list");
    if (s.isString) {
        v.set("current", s.currentStr);
    } else {
        v.set("current", s.current);
        v.set("values", int64Array(s.values));          // list of options, or [min, max, step] for a range
        if (!s.setValues.empty() && s.setValues != s.values) v.set("setValues", int64Array(s.setValues));
    }
    return v;
}

static uint32_t resolveCode(const Value& params) {
    if (params["code"].isNumber()) return static_cast<uint32_t>(params["code"].asInt());
    const std::string& name = params["name"].asString();
    if (name.empty()) fail("BAD_REQUEST", "Pass a property \"name\" (e.g. IsoSensitivity) or a numeric \"code\".");
    int32_t code = static_cast<int32_t>(CrDevicePropertyCode(name));
    if (code < 0) fail("UNKNOWN_PROPERTY", "Unknown property name: " + name);
    return static_cast<uint32_t>(code);
}

static int64_t parseValue(const Value& v) {
    if (v.isNumber()) return v.asInt();
    if (v.isString()) {
        const std::string& s = v.asString();
        try {
            if (s.rfind("0x", 0) == 0 || s.rfind("0X", 0) == 0) return static_cast<int64_t>(std::stoull(s.substr(2), nullptr, 16));
            return std::stoll(s);
        } catch (...) {
        }
    }
    fail("BAD_REQUEST", "\"value\" must be a number or a numeric string.");
}

// Wait until OnPropertyChangedCodes reports `code`, or until the deadline.
static bool waitForChange(uint32_t code, int timeoutMs) {
    std::unique_lock<std::mutex> lock(S.m);
    return S.cv.wait_for(lock, std::chrono::milliseconds(timeoutMs), [&] {
        return S.changedCodes.count(code) > 0 || S.conn != ConnState::Connected;
    }) && S.changedCodes.count(code) > 0;
}

static void clearChanged(uint32_t code) {
    std::lock_guard<std::mutex> lock(S.m);
    S.changedCodes.erase(code);
}

// ---------------------------------------------------------------------------
// Methods

static Value cameraInfoJson(const SDK::ICrCameraObjectInfo* info) {
    Value v = Value::object();
    v.set("model", std::string(info->GetModel()));
    std::string id;
    if (std::string(info->GetConnectionTypeName()) == "IP") id = info->GetMACAddressChar();
    else id = std::string(reinterpret_cast<const char*>(info->GetId()));
    v.set("id", id);
    v.set("connection", std::string(info->GetConnectionTypeName()));
    return v;
}

static Value methodListCameras(const Value&) {
    if (isConnected()) {
        Value list = Value::array();
        Value cam = Value::object();
        cam.set("model", S.model).set("id", S.id).set("connection", "USB").set("connected", true);
        list.push(cam);
        Value r = Value::object();
        r.set("cameras", list);
        return r;
    }
    ensureInit();
    SDK::ICrEnumCameraObjectInfo* e = nullptr;
    SDK::CrError err = SDK::EnumCameraObjects(&e, 3);
    Value list = Value::array();
    if (!err && e) {
        for (CrInt32u i = 0; i < e->GetCount(); ++i) list.push(cameraInfoJson(e->GetCameraObjectInfo(i)));
    }
    if (e) e->Release();
    Value r = Value::object();
    r.set("cameras", list);
    return r;
}

static Value methodStatus(const Value&) {
    Value r = Value::object();
    std::lock_guard<std::mutex> lock(S.m);
    r.set("connected", S.conn == ConnState::Connected);
    r.set("model", S.model);
    r.set("id", S.id);
    return r;
}

static void releaseDevice() {
    if (S.handle) {
        SDK::ReleaseDevice(S.handle);
        S.handle = 0;
    }
}

static Value methodConnect(const Value& params) {
    if (isConnected()) return methodStatus(params);
    ensureInit();
    releaseDevice();

    SDK::ICrEnumCameraObjectInfo* e = nullptr;
    SDK::CrError err = SDK::EnumCameraObjects(&e, 3);
    if (err || !e || e->GetCount() == 0) {
        if (e) e->Release();
        fail("NO_CAMERA",
             "No camera found. Check that the camera is on, connected by USB, and that its USB connection mode "
             "is set to Remote Shooting (PC Remote).");
    }
    CrInt32u index = params["index"].isNumber() ? static_cast<CrInt32u>(params["index"].asInt()) : 0;
    if (index >= e->GetCount()) {
        e->Release();
        fail("BAD_REQUEST", "Camera index out of range.");
    }
    const SDK::ICrCameraObjectInfo* info = e->GetCameraObjectInfo(index);
    Value infoJson = cameraInfoJson(info);
    if (info->GetSSHsupport() == SDK::CrSSHsupport_ON) {
        e->Release();
        fail("UNSUPPORTED", "This camera requires SSH authentication (network connection), which the bridge does not support yet.");
    }

    {
        std::lock_guard<std::mutex> lock(S.m);
        S.conn = ConnState::Connecting;
        S.lastError = 0;
        S.model = infoJson["model"].asString();
        S.id = infoJson["id"].asString();
        S.changedCodes.clear();
    }
    err = SDK::Connect(const_cast<SDK::ICrCameraObjectInfo*>(info), &g_callback, &S.handle, SDK::CrSdkControlMode_Remote,
                       SDK::CrReconnecting_ON);
    e->Release();
    if (err) {
        std::lock_guard<std::mutex> lock(S.m);
        S.conn = ConnState::Idle;
        fail("CONNECT_FAILED", "Connect failed: " + sdkErrorText(err));
    }

    int timeoutMs = params["timeoutMs"].isNumber() ? static_cast<int>(params["timeoutMs"].asInt()) : 15000;
    {
        std::unique_lock<std::mutex> lock(S.m);
        S.cv.wait_for(lock, std::chrono::milliseconds(timeoutMs), [] { return S.conn != ConnState::Connecting; });
        if (S.conn != ConnState::Connected) {
            uint32_t le = S.lastError;
            S.conn = ConnState::Idle;
            lock.unlock();
            releaseDevice();
            fail("CONNECT_FAILED", le ? "Camera refused the connection: " + sdkErrorText(le) : "Timed out waiting for the camera to connect.");
        }
    }
    // The camera sends a burst of property notifications right after connecting; let it settle.
    std::this_thread::sleep_for(std::chrono::milliseconds(1000));
    logLine("connected to " + S.model + " (" + S.id + ")");
    return methodStatus(params);
}

static Value methodDisconnect(const Value&) {
    if (isConnected()) {
        SDK::Disconnect(S.handle);
        std::unique_lock<std::mutex> lock(S.m);
        S.cv.wait_for(lock, std::chrono::milliseconds(5000), [] { return S.conn != ConnState::Connected; });
        S.conn = ConnState::Idle;
    }
    releaseDevice();
    Value r = Value::object();
    r.set("connected", false);
    return r;
}

static Value methodGet(const Value& params) {
    requireConnected();
    Value props = Value::array();
    if (params["names"].isArray()) {
        // One unsupported property must not fail the whole batch.
        for (const auto& n : params["names"].items()) {
            Value p = Value::object();
            p.set("name", n.asString());
            try {
                props.push(snapshotToJson(readProperty(resolveCode(p))));
            } catch (const BridgeError& e) {
                Value v = Value::object();
                v.set("name", n.asString()).set("available", false).set("error", e.message);
                props.push(v);
            }
        }
    } else {
        props.push(snapshotToJson(readProperty(resolveCode(params))));
    }
    Value r = Value::object();
    r.set("properties", props);
    return r;
}

// Every property the camera reports right now, in one SDK call.
static Value methodGetAll(const Value&) {
    requireConnected();
    SDK::CrDeviceProperty* list = nullptr;
    CrInt32 n = 0;
    SDK::CrError err = SDK::GetDeviceProperties(S.handle, &list, &n);
    if (err) fail("SDK_ERROR", "GetDeviceProperties failed: " + sdkErrorText(err));
    Value props = Value::array();
    for (CrInt32 i = 0; list && i < n; ++i) props.push(snapshotToJson(snapshotFrom(list[i])));
    if (list) SDK::ReleaseDeviceProperties(S.handle, list);
    Value r = Value::object();
    r.set("properties", props);
    return r;
}

static Value methodSet(const Value& params) {
    requireConnected();
    uint32_t code = resolveCode(params);
    int64_t value = parseValue(params["value"]);
    int timeoutMs = params["timeoutMs"].isNumber() ? static_cast<int>(params["timeoutMs"].asInt()) : 5000;

    PropertySnapshot before = readProperty(code);
    std::string name = CrDevicePropertyString(static_cast<SDK::CrDevicePropertyCode>(code));
    if (!before.available) fail("PROPERTY_UNAVAILABLE", name + " is not available on this camera right now.");
    if (before.isString) fail("UNSUPPORTED", name + " is a text property; setting text is not supported yet.");
    if (!before.setEnabled) {
        Value d = Value::object();
        d.set("property", snapshotToJson(before));
        fail("NOT_SETTABLE", name + " cannot be changed in the camera's current mode.", d);
    }

    // Validate against what the camera says it accepts.
    const std::vector<int64_t>& allowed = before.setValues.empty() ? before.values : before.setValues;
    bool isRange = (before.dataType & SDK::CrDataType_RangeBit) != 0;
    if (isRange && allowed.size() >= 2) {
        int64_t lo = allowed[0], hi = allowed[1], step = allowed.size() >= 3 ? allowed[2] : 0;
        if (value < lo || value > hi || (step > 0 && (value - lo) % step != 0)) {
            Value d = Value::object();
            d.set("property", snapshotToJson(before));
            fail("INVALID_VALUE", name + " must be between " + std::to_string(lo) + " and " + std::to_string(hi) +
                                      (step > 0 ? " in steps of " + std::to_string(step) : "") + ".", d);
        }
    } else if (!isRange && !allowed.empty()) {
        bool ok = false;
        for (int64_t a : allowed) ok = ok || a == value;
        if (!ok) {
            Value d = Value::object();
            d.set("property", snapshotToJson(before));
            fail("INVALID_VALUE", name + " does not accept " + std::to_string(value) + " right now.", d);
        }
    }

    Value r = Value::object();
    r.set("before", snapshotToJson(before));
    if (before.current == value) {
        r.set("changed", false).set("confirmed", true).set("after", snapshotToJson(before));
        return r;
    }

    clearChanged(code);
    SDK::CrDeviceProperty prop;
    prop.SetCode(code);
    prop.SetValueType(static_cast<SDK::CrDataType>(before.dataType));
    prop.SetCurrentValue(static_cast<uint64_t>(value));
    auto started = Clock::now();
    SDK::CrError err = SDK::SetDeviceProperty(S.handle, &prop);
    if (err) fail("SET_FAILED", "SetDeviceProperty failed: " + sdkErrorText(err));

    bool notified = waitForChange(code, timeoutMs);
    PropertySnapshot after = readProperty(code);
    auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - started).count();
    r.set("changed", true);
    r.set("notified", notified);
    r.set("confirmed", after.current == value);
    r.set("elapsedMs", static_cast<int64_t>(elapsed));
    r.set("after", snapshotToJson(after));
    return r;
}

static std::string base64(const uint8_t* data, size_t len) {
    static const char* tbl = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((len + 2) / 3) * 4);
    for (size_t i = 0; i < len; i += 3) {
        uint32_t n = static_cast<uint32_t>(data[i]) << 16;
        if (i + 1 < len) n |= static_cast<uint32_t>(data[i + 1]) << 8;
        if (i + 2 < len) n |= data[i + 2];
        out += tbl[(n >> 18) & 63];
        out += tbl[(n >> 12) & 63];
        out += i + 1 < len ? tbl[(n >> 6) & 63] : '=';
        out += i + 2 < len ? tbl[n & 63] : '=';
    }
    return out;
}

static Value methodLiveView(const Value&) {
    requireConnected();
    SDK::CrImageInfo info;
    SDK::CrError err = SDK::GetLiveViewImageInfo(S.handle, &info);
    if (err) fail("LIVE_VIEW_FAILED", "GetLiveViewImageInfo failed: " + sdkErrorText(err));
    CrInt32u bufSize = info.GetBufferSize();
    if (bufSize == 0) fail("LIVE_VIEW_FAILED", "The camera reported an empty live view buffer.");
    std::vector<CrInt8u> buf(bufSize);
    SDK::CrImageDataBlock block;
    block.SetData(buf.data());
    block.SetSize(bufSize);
    // The first frame can lag right after connecting; retry briefly.
    for (int attempt = 0;; ++attempt) {
        err = SDK::GetLiveViewImage(S.handle, &block);
        if (!err && block.GetImageSize() > 0) break;
        if (attempt >= 5) fail("LIVE_VIEW_FAILED", "GetLiveViewImage failed: " + sdkErrorText(err));
        std::this_thread::sleep_for(std::chrono::milliseconds(200));
    }
    Value r = Value::object();
    r.set("mimeType", "image/jpeg");
    r.set("bytes", static_cast<int64_t>(block.GetImageSize()));
    r.set("data", base64(block.GetImageData(), block.GetImageSize()));
    return r;
}

static Value methodMovieRecord(const Value& params) {
    requireConnected();
    const std::string& action = params["action"].asString();
    if (action != "start" && action != "stop") fail("BAD_REQUEST", "action must be \"start\" or \"stop\".");
    const uint32_t code = SDK::CrDeviceProperty_RecordingState;
    PropertySnapshot before = readProperty(code);
    bool recording = before.available && before.current == SDK::CrMovie_Recording_State_Recording;
    Value r = Value::object();
    if ((action == "start") == recording) {
        r.set("changed", false).set("recordingState", before.current);
        return r;
    }
    clearChanged(code);
    // A7 IV: "Down" starts recording and "Up" stops it (see CrCommandId_MovieRecord in the API reference).
    SDK::CrError err = SDK::SendCommand(S.handle, SDK::CrCommandId_MovieRecord,
                                        action == "start" ? SDK::CrCommandParam_Down : SDK::CrCommandParam_Up);
    if (err) fail("COMMAND_FAILED", "MovieRecord command failed: " + sdkErrorText(err));
    bool notified = waitForChange(code, 5000);
    PropertySnapshot after = readProperty(code);
    r.set("changed", true).set("notified", notified).set("recordingState", after.current);
    return r;
}

// ---------------------------------------------------------------------------
// Main loop

static Value dispatch(const std::string& method, const Value& params) {
    if (method == "ping") { Value r = Value::object(); r.set("pong", true); return r; }
    if (method == "status") return methodStatus(params);
    if (method == "list_cameras") return methodListCameras(params);
    if (method == "connect") return methodConnect(params);
    if (method == "disconnect") return methodDisconnect(params);
    if (method == "get") return methodGet(params);
    if (method == "get_all") return methodGetAll(params);
    if (method == "set") return methodSet(params);
    if (method == "live_view") return methodLiveView(params);
    if (method == "movie_record") return methodMovieRecord(params);
    fail("UNKNOWN_METHOD", "Unknown method: " + method);
}

int main() {
    // Keep a private handle to the real stdout for JSON, then point fd 1 at stderr so
    // nothing else (SDK diagnostics, stray prints) can corrupt the protocol stream.
    int jsonFd = dup(STDOUT_FILENO);
    g_out = fdopen(jsonFd, "w");
    dup2(STDERR_FILENO, STDOUT_FILENO);

    Value ready = Value::object();
    ready.set("event", "ready").set("sdkVersion", static_cast<int64_t>(SDK::GetSDKVersion()));
    writeLine(ready);

    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) continue;
        Value id;
        try {
            Value req = json::parse(line);
            id = req["id"];
            Value result = dispatch(req["method"].asString(), req["params"]);
            Value resp = Value::object();
            resp.set("id", id).set("result", result);
            writeLine(resp);
        } catch (const BridgeError& e) {
            Value err = Value::object();
            err.set("code", e.code).set("message", e.message);
            if (!e.data.isNull()) err.set("data", e.data);
            Value resp = Value::object();
            resp.set("id", id).set("error", err);
            writeLine(resp);
        } catch (const std::exception& e) {
            Value err = Value::object();
            err.set("code", "INTERNAL").set("message", e.what());
            Value resp = Value::object();
            resp.set("id", id).set("error", err);
            writeLine(resp);
        }
    }

    // stdin closed: the MCP server is shutting down.
    try {
        methodDisconnect(Value());
    } catch (...) {
    }
    if (S.sdkInitialized) SDK::Release();
    return 0;
}
