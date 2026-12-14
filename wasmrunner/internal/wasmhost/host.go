//go:build cgo

// Package wasmhost runs one Wasm module instance under wasmtime (C API
// directly, so both wasip1 core modules and wasip2 components are handled by
// the same code path). WASI stdio is attached through file paths, so the
// caller bridges the daemon socket to FIFOs at those paths.
package wasmhost

/*
#cgo CFLAGS: -I/opt/homebrew/include
#cgo LDFLAGS: -L/opt/homebrew/lib -lwasmtime
#include <wasmtime.h>
#include <wasmtime/component.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

static wasi_config_t* make_wasi(const char* stdin_path, const char* stdout_path, const char** argv, int argc) {
	wasi_config_t* wasi = wasi_config_new();
	wasi_config_set_argv(wasi, argc, argv);
	bool ok_in = wasi_config_set_stdin_file(wasi, stdin_path);
	bool ok_out = wasi_config_set_stdout_file(wasi, stdout_path);
	wasi_config_inherit_stderr(wasi);
	return wasi;
}

static wasi_config_t* make_wasi_inherit(void) {
	wasi_config_t* wasi = wasi_config_new();
	const char* argv[] = {"main", NULL};
	wasi_config_set_argv(wasi, 1, argv);
	wasi_config_inherit_stdin(wasi);
	wasi_config_inherit_stdout(wasi);
	wasi_config_inherit_stderr(wasi);
	return wasi;
}

// run_core_inherit / run_component_inherit run with the host's own stdio
// (oneshot mode: the runner's stdout is the module's stdout, captured by the
// daemon that spawned the runner).
static wasmtime_error_t* run_core_inherit(const uint8_t* bytes, size_t len, int64_t mem_limit, wasm_trap_t** trap_out) {
	wasm_engine_t* engine = wasm_engine_new();
	wasmtime_store_t* store = wasmtime_store_new(engine, NULL, NULL);
	if (mem_limit > 0) wasmtime_store_limiter(store, mem_limit, -1, -1, -1, -1);
	wasmtime_context_set_wasi(wasmtime_store_context(store), make_wasi_inherit());
	wasmtime_linker_t* linker = wasmtime_linker_new(engine);
	wasmtime_linker_define_wasi(linker);
	wasmtime_module_t* module = NULL;
	wasmtime_error_t* err = wasmtime_module_new(engine, (const wasm_byte_t*)bytes, len, &module);
	if (!err) {
		wasmtime_instance_t inst;
		err = wasmtime_linker_instantiate(linker, wasmtime_store_context(store), module, &inst, trap_out);
		if (!err) {
			wasmtime_extern_t ex;
			if (wasmtime_instance_export_get(wasmtime_store_context(store), &inst, "_start", 6, &ex) && ex.kind == WASMTIME_EXTERN_FUNC) {
				err = wasmtime_func_call(wasmtime_store_context(store), &ex.of.func, NULL, 0, NULL, 0, trap_out);
			} else {
				err = wasmtime_error_new("module has no _start export");
			}
		}
		wasmtime_module_delete(module);
	}
	wasmtime_linker_delete(linker);
	wasmtime_store_delete(store);
	wasm_engine_delete(engine);
	return err;
}

static wasmtime_error_t* run_component_inherit(const uint8_t* bytes, size_t len, int64_t mem_limit, wasm_trap_t** trap_out) {
	wasm_engine_t* engine = wasm_engine_new();
	wasmtime_store_t* store = wasmtime_store_new(engine, NULL, NULL);
	if (mem_limit > 0) wasmtime_store_limiter(store, mem_limit, -1, -1, -1, -1);
	wasmtime_context_set_wasi(wasmtime_store_context(store), make_wasi_inherit());
	wasmtime_component_linker_t* linker = wasmtime_component_linker_new(engine);
	wasmtime_component_linker_add_wasip2(linker);
	wasmtime_component_t* component = NULL;
	wasmtime_error_t* err = wasmtime_component_new(engine, (const wasm_byte_t*)bytes, len, &component);
	if (!err) {
		wasmtime_component_instance_t inst;
		err = wasmtime_component_linker_instantiate(linker, wasmtime_store_context(store), component, &inst);
		if (!err) {
			const char* iface = "wasi:cli/run@0.2.12";
			const char* fname = "run";
			wasmtime_component_export_index_t* iface_idx =
				wasmtime_component_instance_get_export_index(&inst, wasmtime_store_context(store), NULL, iface, strlen(iface));
			wasmtime_component_export_index_t* idx =
				iface_idx ? wasmtime_component_instance_get_export_index(&inst, wasmtime_store_context(store), iface_idx, fname, strlen(fname)) : NULL;
			if (idx) {
				wasmtime_component_func_t func;
				if (wasmtime_component_instance_get_func(&inst, wasmtime_store_context(store), idx, &func)) {
					wasmtime_component_val_t args[1] = {0};
					wasmtime_component_val_t results[1] = {0};
					err = wasmtime_component_func_call(&func, wasmtime_store_context(store), args, 0, results, 1);
				}
			} else {
				err = wasmtime_error_new("component has no wasi:cli/run@0.2.12 export");
			}
		}
		wasmtime_component_delete(component);
	}
	wasmtime_component_linker_delete(linker);
	wasmtime_store_delete(store);
	wasm_engine_delete(engine);
	return err;
}

static wasmtime_error_t* run_core(const uint8_t* bytes, size_t len,
                                  const char* stdin_path, const char* stdout_path,
                                  int64_t mem_limit, const char** argv, int argc,
                                  wasm_trap_t** trap_out) {
	wasm_engine_t* engine = wasm_engine_new();
	wasmtime_store_t* store = wasmtime_store_new(engine, NULL, NULL);
	if (mem_limit > 0) wasmtime_store_limiter(store, mem_limit, -1, -1, -1, -1);
	wasmtime_context_set_wasi(wasmtime_store_context(store), make_wasi(stdin_path, stdout_path, argv, argc));
	wasmtime_linker_t* linker = wasmtime_linker_new(engine);
	wasmtime_linker_define_wasi(linker);
		wasmtime_error_t* err = NULL;
	if (!err) {
		wasmtime_module_t* module = NULL;
		err = wasmtime_module_new(engine, (const wasm_byte_t*)bytes, len, &module);
		if (!err) {
			wasmtime_instance_t inst;
			err = wasmtime_linker_instantiate(linker, wasmtime_store_context(store), module, &inst, trap_out);
			if (!err) {
				wasmtime_extern_t ex;
				bool ok = wasmtime_instance_export_get(wasmtime_store_context(store), &inst, "_start", 6, &ex);
				if (ok && ex.kind == WASMTIME_EXTERN_FUNC) {
					err = wasmtime_func_call(wasmtime_store_context(store), &ex.of.func, NULL, 0, NULL, 0, trap_out);
				} else {
					err = wasmtime_error_new("module has no _start export");
				}
			}
			wasmtime_module_delete(module);
		}
	}
	wasmtime_linker_delete(linker);
	wasmtime_store_delete(store);
	wasm_engine_delete(engine);
	return err;
}

static wasmtime_error_t* run_component(const uint8_t* bytes, size_t len,
                                       const char* stdin_path, const char* stdout_path,
                                       int64_t mem_limit, const char** argv, int argc,
                                       wasm_trap_t** trap_out) {
	wasm_engine_t* engine = wasm_engine_new();
	wasmtime_store_t* store = wasmtime_store_new(engine, NULL, NULL);
	if (mem_limit > 0) wasmtime_store_limiter(store, mem_limit, -1, -1, -1, -1);
	wasmtime_context_set_wasi(wasmtime_store_context(store), make_wasi(stdin_path, stdout_path, argv, argc));
	wasmtime_component_linker_t* linker = wasmtime_component_linker_new(engine);
	wasmtime_component_linker_add_wasip2(linker);
	wasmtime_component_t* component = NULL;
	wasmtime_error_t* err = wasmtime_component_new(engine, (const wasm_byte_t*)bytes, len, &component);
	if (!err) {
		wasmtime_component_instance_t inst;
		err = wasmtime_component_linker_instantiate(linker, wasmtime_store_context(store), component, &inst);
		if (!err) {
			const char* iface = "wasi:cli/run@0.2.12";
			const char* fname = "run";
			wasmtime_component_export_index_t* iface_idx =
				wasmtime_component_instance_get_export_index(&inst, wasmtime_store_context(store), NULL, iface, strlen(iface));
			wasmtime_component_export_index_t* idx =
				iface_idx ? wasmtime_component_instance_get_export_index(&inst, wasmtime_store_context(store), iface_idx, fname, strlen(fname)) : NULL;
			if (idx) {
				wasmtime_component_func_t func;
				bool ok = wasmtime_component_instance_get_func(&inst, wasmtime_store_context(store), idx, &func);
				if (ok) {
					wasmtime_component_val_t results[1] = {0};
					wasmtime_component_val_t args[1] = {0}; err = wasmtime_component_func_call(&func, wasmtime_store_context(store), args, 0, results, 1);
				}
			} else {
				err = wasmtime_error_new("component has no wasi:cli/run@0.2.12 export");
			}
		}
		wasmtime_component_delete(component);
	}
	wasmtime_component_linker_delete(linker);
	wasmtime_store_delete(store);
	wasm_engine_delete(engine);
	return err;
}
*/
import "C"

import (
	"fmt"
	"unsafe"
)

// cArgv builds a NULL-terminated C argv from args (args[0] is the program
// name). The returned slice and strings must be freed with freeCArgv.
func cArgv(args []string) (argv **C.char, argc C.int, keepAlive []unsafe.Pointer) {
	if len(args) == 0 {
		args = []string{"agent"}
	}
	cargs := make([]*C.char, len(args)+1)
	for i, a := range args {
		cs := C.CString(a)
		keepAlive = append(keepAlive, unsafe.Pointer(cs))
		cargs[i] = cs
	}
	cargs[len(args)] = nil
	return (**C.char)(unsafe.Pointer(&cargs[0])), C.int(len(args)), keepAlive
}

func freeCArgv(argv **C.char, keepAlive []unsafe.Pointer) {
	for _, p := range keepAlive {
		C.free(p)
	}
}

// Run instantiates the module and runs it to completion. format is "wasip1"
// (core module, _start) or "wasip2" (component, wasi:cli/run#run). WASI stdio
// is attached to the given file paths. args become the module's WASI argv
// (without args, argv is just ["agent"]).
func Run(format string, moduleBytes []byte, stdinPath, stdoutPath string, args ...string) error {
	return RunWithLimit(format, moduleBytes, stdinPath, stdoutPath, 0, args...)
}

// RunWithLimit is Run with a linear-memory cap in bytes (0 = wasmtime default),
// the wasm form of [agents] max_memory_mb (adr/wasm-agents.md §2).
func RunWithLimit(format string, moduleBytes []byte, stdinPath, stdoutPath string, memLimitBytes int64, args ...string) error {
	cIn := C.CString(stdinPath)
	defer C.free(unsafe.Pointer(cIn))
	cOut := C.CString(stdoutPath)
	defer C.free(unsafe.Pointer(cOut))
	argv, argc, keepAlive := cArgv(args)
	defer freeCArgv(argv, keepAlive)
	var trap *C.wasm_trap_t
	var err *C.wasmtime_error_t
	if format == "wasip2" {
		err = C.run_component((*C.uint8_t)(unsafe.Pointer(&moduleBytes[0])), C.size_t(len(moduleBytes)), cIn, cOut, C.int64_t(memLimitBytes), argv, argc, &trap)
	} else {
		err = C.run_core((*C.uint8_t)(unsafe.Pointer(&moduleBytes[0])), C.size_t(len(moduleBytes)), cIn, cOut, C.int64_t(memLimitBytes), argv, argc, &trap)
	}
	if err != nil {
		var status C.int
		if C.wasmtime_error_exit_status(err, &status) && status == 0 {
			C.wasmtime_error_delete(err)
			return nil // clean WASI proc_exit(0)
		}
		var bv C.wasm_name_t
		C.wasmtime_error_message(err, &bv)
		msg := C.GoStringN((*C.char)(bv.data), C.int(bv.size))
		C.wasmtime_error_delete(err)
		return fmt.Errorf("wasm host: %s", msg)
	}
	if trap != nil {
		var bv C.wasm_name_t
		C.wasm_trap_message(trap, &bv)
		msg := C.GoStringN((*C.char)(bv.data), C.int(bv.size))
		C.wasm_trap_delete(trap)
		return fmt.Errorf("wasm trap: %s", msg)
	}
	return nil
}

// RunInherit runs the module with the host process's own stdio (oneshot mode).
func RunInherit(format string, moduleBytes []byte) (exitCode int, err error) {
	return RunInheritWithLimit(format, moduleBytes, 0)
}

// RunInheritWithLimit is RunInherit with a linear-memory cap in bytes.
func RunInheritWithLimit(format string, moduleBytes []byte, memLimitBytes int64) (exitCode int, err error) {
	var trap *C.wasm_trap_t
	var werr *C.wasmtime_error_t
	if format == "wasip2" {
		werr = C.run_component_inherit((*C.uint8_t)(unsafe.Pointer(&moduleBytes[0])), C.size_t(len(moduleBytes)), C.int64_t(memLimitBytes), &trap)
	} else {
		werr = C.run_core_inherit((*C.uint8_t)(unsafe.Pointer(&moduleBytes[0])), C.size_t(len(moduleBytes)), C.int64_t(memLimitBytes), &trap)
	}
	if werr != nil {
		var status C.int
		if C.wasmtime_error_exit_status(werr, &status) {
			C.wasmtime_error_delete(werr)
			return int(status), nil
		}
		var bv C.wasm_name_t
		C.wasmtime_error_message(werr, &bv)
		msg := C.GoStringN((*C.char)(bv.data), C.int(bv.size))
		C.wasmtime_error_delete(werr)
		return 1, fmt.Errorf("wasm host: %s", msg)
	}
	return 0, nil
}
