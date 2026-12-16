# Builds the native bridge with the Xcode Command Line Tools (no Xcode, no CMake).
# Run `node scripts/prepare-sdk.mjs` first (npm run build does this).

VENDOR   := vendor/crsdk
BUILD    := build
BIN      := $(BUILD)/sony-bridge
ARCH     ?= $(shell uname -m)

CXX      ?= clang++
CXXFLAGS := -std=c++17 -O2 -Wall -Wno-deprecated-declarations -arch $(ARCH) \
            -mmacosx-version-min=12.1 -isystem $(VENDOR)/include -isystem $(VENDOR)/debug
LDFLAGS  := -arch $(ARCH) -L$(VENDOR)/lib -lCr_Core -Wl,-rpath,@executable_path

SRCS     := src/bridge.cpp src/json.cpp $(VENDOR)/debug/CrDebugString.cpp
OBJS     := $(patsubst %.cpp,$(BUILD)/obj/%.o,$(notdir $(SRCS)))

# Sony's macOS layout: the core libraries sit next to the executable, and the
# adapters live in Contents/Frameworks/CrAdapter relative to it.
LIBS_OUT := $(BUILD)/libCr_Core.dylib $(BUILD)/Contents/Frameworks/CrAdapter/libCr_PTP_USB.dylib

all: $(BIN) $(LIBS_OUT)

$(BUILD)/obj/%.o: src/%.cpp src/json.h | $(BUILD)/obj
	$(CXX) $(CXXFLAGS) -c $< -o $@

$(BUILD)/obj/CrDebugString.o: $(VENDOR)/debug/CrDebugString.cpp | $(BUILD)/obj
	$(CXX) $(CXXFLAGS) -w -c $< -o $@

$(BIN): $(OBJS)
	$(CXX) $(OBJS) $(LDFLAGS) -o $@

$(LIBS_OUT): | $(BUILD)
	cp $(VENDOR)/lib/*.dylib $(BUILD)/
	mkdir -p $(BUILD)/Contents/Frameworks/CrAdapter
	cp $(VENDOR)/lib/CrAdapter/*.dylib $(BUILD)/Contents/Frameworks/CrAdapter/

$(BUILD) $(BUILD)/obj:
	mkdir -p $@

clean:
	rm -rf $(BUILD)

.PHONY: all clean
