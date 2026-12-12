#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

// The window owns the only writer of our stdin pipe, including on a crash.
int main(int argc, char **argv) {
    if (argc < 2) return 64;
    pid_t child = fork();
    if (child < 0) return 71;
    if (!child) {
        if (setpgid(0, 0) || !freopen("/dev/null", "r", stdin)) _exit(71);
        execv(argv[1], argv + 1);
        _exit(127);
    }
    if (setpgid(child, child) && errno != EACCES) {
        kill(child, SIGKILL);
        waitpid(child, NULL, 0);
        return 71;
    }
    struct pollfd owner = {STDIN_FILENO, POLLIN, 0};
    int status;
    for (;;) {
        if (waitpid(child, &status, WNOHANG) == child) {
            kill(-child, SIGKILL);
            return 1;
        }
        int n = poll(&owner, 1, 100);
        if (n > 0 || (n < 0 && errno != EINTR)) break;
    }
    kill(child, SIGTERM);
    for (int i = 0; i < 40; ++i) {
        if (waitpid(child, &status, WNOHANG) == child) {
            kill(-child, SIGKILL);
            return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
        }
        usleep(50000);
    }
    kill(-child, SIGKILL);
    waitpid(child, NULL, 0);
    return 124;
}
