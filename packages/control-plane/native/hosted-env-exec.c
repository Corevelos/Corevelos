#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char *argv[]) {
    if (argc < 2) {
        fputs("Corevelos environment launcher needs an application command.\n", stderr);
        return 125;
    }
    FILE *input = fopen("/.__corevelos-environment", "rb");
    if (input == NULL) {
        fputs("Corevelos runtime environment could not be opened.\n", stderr);
        return 125;
    }

    char *entry = NULL;
    size_t capacity = 0;
    size_t total = 0;
    ssize_t length;
    int valid = 1;
    while ((length = getdelim(&entry, &capacity, '\0', input)) != -1) {
        total += (size_t)length;
        char *equals = strchr(entry, '=');
        if (total > 65536 || entry[length - 1] != '\0' || equals == NULL || equals == entry) {
            valid = 0;
            break;
        }
        *equals = '\0';
        if (setenv(entry, equals + 1, 1) != 0) {
            valid = 0;
            break;
        }
    }
    if (!feof(input) || ferror(input)) valid = 0;
    fclose(input);
    free(entry);
    if (!valid) {
        fputs("Corevelos runtime environment is invalid.\n", stderr);
        return 125;
    }
    execvp(argv[1], argv + 1);
    int status = errno == ENOENT ? 127 : 126;
    fputs("Corevelos could not execute the application command.\n", stderr);
    return status;
}
