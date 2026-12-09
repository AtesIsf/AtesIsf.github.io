// riscv-tests we deliberately do not pass, each with the reason.
// Keys are ELF file names in tests/fixtures/riscv-tests/.
export default {
  "rv64mi-p-breakpoint": "needs the debug trigger CSRs (tselect, tdata*); " +
    "RIO never touches them, so they are EmuUnsupported",
};
