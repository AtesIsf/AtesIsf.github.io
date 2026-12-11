// shortcut: no devices yet; step 6 of the migration ports devices.js.
#include "emu.h"

int mmio_read(uint64_t pa, int size, uint32_t *v) {
  (void)pa; (void)size; (void)v;
  return NONE;
}

int mmio_write(uint64_t pa, int size, uint32_t v) {
  (void)pa; (void)size; (void)v;
  return NONE;
}

int bus_check(uint64_t pa) { (void)pa; return OK; }
bool plic_seip(void) { return false; }
bool plic_meip(void) { return false; }
void devices_reset(void) {}
EXPORT("uart_in") void uart_in(uint32_t b) { (void)b; }
EXPORT("plic_seip") int32_t seip(void) { return plic_seip(); }
EXPORT("plic_meip") int32_t meip(void) { return plic_meip(); }
