# flowscaped / gpuctl 构建
CC      ?= cc
CFLAGS  ?= -O2 -g -Wall -Wextra
override CFLAGS += -std=c11 -D_GNU_SOURCE -pthread -Iinclude
LDLIBS  += -lm -lrt -pthread

SRCS := $(wildcard src/*.c)
OBJS := $(patsubst src/%.c,build/%.o,$(SRCS))

.PHONY: all clean
all: build/flowscaped build/gpuctl

build/%.o: src/%.c include/flowscaped.h include/protocol.h | build
	$(CC) $(CFLAGS) -c $< -o $@

build/flowscaped: $(OBJS)
	$(CC) $(CFLAGS) $^ -o $@ $(LDLIBS)

build/gpuctl: tools/gpuctl.c | build
	$(CC) $(CFLAGS) $< -o $@

build:
	mkdir -p build

clean:
	rm -rf build
