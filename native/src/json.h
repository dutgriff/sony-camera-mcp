// Minimal JSON value, parser and serializer for the bridge's line protocol.
// Numbers are kept as double plus an exact int64 when integral, which is enough
// for camera property values (they fit in 53 bits in practice; we also accept hex strings).
#pragma once
#include <cstdint>
#include <map>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

namespace json {

class Value {
public:
    enum class Type { Null, Bool, Number, String, Array, Object };

    Value() = default;
    Value(std::nullptr_t) {}
    Value(bool b) : type_(Type::Bool), bool_(b) {}
    Value(int v) : type_(Type::Number), num_(v), int_(v), isInt_(true) {}
    Value(int64_t v) : type_(Type::Number), num_(static_cast<double>(v)), int_(v), isInt_(true) {}
    Value(uint64_t v) : Value(static_cast<int64_t>(v)) {}
    Value(uint32_t v) : Value(static_cast<int64_t>(v)) {}
    Value(double v) : type_(Type::Number), num_(v) {}
    Value(const char* s) : type_(Type::String), str_(s) {}
    Value(std::string s) : type_(Type::String), str_(std::move(s)) {}

    static Value array() { Value v; v.type_ = Type::Array; return v; }
    static Value object() { Value v; v.type_ = Type::Object; return v; }

    Type type() const { return type_; }
    bool isNull() const { return type_ == Type::Null; }
    bool isNumber() const { return type_ == Type::Number; }
    bool isString() const { return type_ == Type::String; }
    bool isObject() const { return type_ == Type::Object; }
    bool isArray() const { return type_ == Type::Array; }

    bool asBool() const { return type_ == Type::Bool && bool_; }
    double asDouble() const { return num_; }
    int64_t asInt() const { return isInt_ ? int_ : static_cast<int64_t>(num_); }
    const std::string& asString() const { return str_; }
    const std::vector<Value>& items() const { return arr_; }

    // object access
    bool has(const std::string& k) const { return type_ == Type::Object && obj_.count(k) > 0; }
    const Value& operator[](const std::string& k) const;
    Value& set(const std::string& k, Value v);
    // array append
    Value& push(Value v);

    std::string dump() const;

private:
    Type type_ = Type::Null;
    bool bool_ = false;
    double num_ = 0;
    int64_t int_ = 0;
    bool isInt_ = false;
    std::string str_;
    std::vector<Value> arr_;
    std::map<std::string, Value> obj_;
    std::vector<std::string> order_;  // keep insertion order for readable output

    friend class Parser;
    friend void dumpObject(const Value& v, std::string& out);
};

Value parse(const std::string& text);  // throws std::runtime_error

}  // namespace json
