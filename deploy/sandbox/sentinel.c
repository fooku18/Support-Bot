/*
 * The sandbox daemon's sentinel (apps/sandbox/README.md, "The sentinel"):
 * PID 1 of a container that blocks until SIGTERM or SIGINT and exits 0, or
 * exits 0 at once with --exit. As PID 1 it gets no default signal action,
 * so it installs handlers; otherwise `docker stop` waits for its timeout.
 */
#include <signal.h>
#include <string.h>
#include <unistd.h>

static void bye(int signal_number) {
  (void)signal_number;
  _exit(0);
}

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "--exit") == 0) return 0;
  signal(SIGTERM, bye);
  signal(SIGINT, bye);
  for (;;) pause();
}
