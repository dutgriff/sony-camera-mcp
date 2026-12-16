#include "json.h"

#include <cmath>
#include <cstdio>
#include <cstdlib>

namespace json {

static const Value kNull;

const Value& Value::operator[](const std::string& k) const {
    if (type_ != Type::Object) return kNull;
    auto it = obj_.find(k);
    return it == obj_.end() ? kNull : it->second;
}

Value& Value::set(const std::string& k, Value v) {
    if (type_ != Type::Object) { *this = object(); }
    if (!obj_.count(k)) order_.push_back(k);
    obj_[k] = std::move(v);
    return *this;
}

Value& Value::push(Value v) {
    if (type_ != Type::Array) { *this = array(); }
    arr_.push_back(std::move(v));
    return *this;
}

static void escape(const std::string& s, std::string& out) {
    out += '"';
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof buf, "\\u%04x", c);
                    out += buf;
                } else {
                    out += static_cast<char>(c);
                }
        }
    }
    out += '"';
}

static void dumpTo(const Value& v, std::string& out);

void dumpObject(const Value& v, std::string& out) {
    out += '{';
    bool first = true;
    for (const auto& k : v.order_) {
        if (!first) out += ',';
        first = false;
        escape(k, out);
        out += ':';
        dumpTo(v.obj_.at(k), out);
    }
    out += '}';
}

std::string Value::dump() const {
    std::string out;
    dumpTo(*this, out);
    return out;
}

static void dumpTo(const Value& v, std::string& out) {
    switch (v.type()) {
        case Value::Type::Null: out += "null"; break;
        case Value::Type::Bool: out += v.asBool() ? "true" : "false"; break;
        case Value::Type::Number: {
            double d = v.asDouble();
            if (std::floor(d) == d && std::fabs(d) < 9.0e15) {
                out += std::to_string(v.asInt());
            } else {
                char buf[32];
                std::snprintf(buf, sizeof buf, "%.17g", d);
                out += buf;
            }
            break;
        }
        case Value::Type::String: escape(v.asString(), out); break;
        case Value::Type::Array: {
            out += '[';
            bool first = true;
            for (const auto& item : v.items()) {
                if (!first) out += ',';
                first = false;
                dumpTo(item, out);
            }
            out += ']';
            break;
        }
        case Value::Type::Object: dumpObject(v, out); break;
    }
}

class Parser {
public:
    explicit Parser(const std::string& s) : s_(s) {}

    Value parseValue() {
        ws();
        if (i_ >= s_.size()) fail("unexpected end");
        char c = s_[i_];
        if (c == '{') return parseObject();
        if (c == '[') return parseArray();
        if (c == '"') return Value(parseString());
        if (c == 't') { expect("true"); return Value(true); }
        if (c == 'f') { expect("false"); return Value(false); }
        if (c == 'n') { expect("null"); return Value(); }
        return parseNumber();
    }

    void finish() {
        ws();
        if (i_ != s_.size()) fail("trailing characters");
    }

private:
    const std::string& s_;
    size_t i_ = 0;

    [[noreturn]] void fail(const char* msg) {
        throw std::runtime_error(std::string("JSON parse error: ") + msg + " at " + std::to_string(i_));
    }
    void ws() {
        while (i_ < s_.size() && (s_[i_] == ' ' || s_[i_] == '\t' || s_[i_] == '\n' || s_[i_] == '\r')) ++i_;
    }
    void expect(const char* lit) {
        for (const char* p = lit; *p; ++p, ++i_) {
            if (i_ >= s_.size() || s_[i_] != *p) fail("bad literal");
        }
    }
    std::string parseString() {
        std::string out;
        ++i_;  // opening quote
        while (true) {
            if (i_ >= s_.size()) fail("unterminated string");
            char c = s_[i_++];
            if (c == '"') break;
            if (c != '\\') { out += c; continue; }
            if (i_ >= s_.size()) fail("bad escape");
            char e = s_[i_++];
            switch (e) {
                case '"': out += '"'; break;
                case '\\': out += '\\'; break;
                case '/': out += '/'; break;
                case 'b': out += '\b'; break;
                case 'f': out += '\f'; break;
                case 'n': out += '\n'; break;
                case 'r': out += '\r'; break;
                case 't': out += '\t'; break;
                case 'u': {
                    if (i_ + 4 > s_.size()) fail("bad unicode escape");
                    unsigned cp = static_cast<unsigned>(std::strtoul(s_.substr(i_, 4).c_str(), nullptr, 16));
                    i_ += 4;
                    // BMP only; enough for our protocol (ASCII in practice).
                    if (cp < 0x80) out += static_cast<char>(cp);
                    else if (cp < 0x800) { out += static_cast<char>(0xC0 | (cp >> 6)); out += static_cast<char>(0x80 | (cp & 0x3F)); }
                    else { out += static_cast<char>(0xE0 | (cp >> 12)); out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F)); out += static_cast<char>(0x80 | (cp & 0x3F)); }
                    break;
                }
                default: fail("bad escape");
            }
        }
        return out;
    }
    Value parseNumber() {
        size_t start = i_;
        if (s_[i_] == '-') ++i_;
        bool isFloat = false;
        while (i_ < s_.size()) {
            char c = s_[i_];
            if (c >= '0' && c <= '9') { ++i_; continue; }
            if (c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-') { isFloat = true; ++i_; continue; }
            break;
        }
        std::string tok = s_.substr(start, i_ - start);
        if (tok.empty() || tok == "-") fail("bad number");
        if (!isFloat) return Value(static_cast<int64_t>(std::strtoll(tok.c_str(), nullptr, 10)));
        return Value(std::strtod(tok.c_str(), nullptr));
    }
    Value parseArray() {
        Value v = Value::array();
        ++i_;
        ws();
        if (i_ < s_.size() && s_[i_] == ']') { ++i_; return v; }
        while (true) {
            v.push(parseValue());
            ws();
            if (i_ >= s_.size()) fail("unterminated array");
            if (s_[i_] == ',') { ++i_; continue; }
            if (s_[i_] == ']') { ++i_; return v; }
            fail("expected , or ]");
        }
    }
    Value parseObject() {
        Value v = Value::object();
        ++i_;
        ws();
        if (i_ < s_.size() && s_[i_] == '}') { ++i_; return v; }
        while (true) {
            ws();
            if (i_ >= s_.size() || s_[i_] != '"') fail("expected key");
            std::string k = parseString();
            ws();
            if (i_ >= s_.size() || s_[i_] != ':') fail("expected :");
            ++i_;
            v.set(k, parseValue());
            ws();
            if (i_ >= s_.size()) fail("unterminated object");
            if (s_[i_] == ',') { ++i_; continue; }
            if (s_[i_] == '}') { ++i_; return v; }
            fail("expected , or }");
        }
    }
};

Value parse(const std::string& text) {
    Parser p(text);
    Value v = p.parseValue();
    p.finish();
    return v;
}

}  // namespace json

