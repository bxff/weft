#include <QByteArray>
#include <QList>
#include <QUuid>
#include <cstdio>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

static QByteArray generation(const struct stat &st)
{
#ifdef __APPLE__
    const auto change = st.st_ctimespec;
#else
    const auto change = st.st_ctim;
#endif
    return QByteArray::number(qulonglong(st.st_dev)) + ':' +
           QByteArray::number(qulonglong(st.st_ino)) + ':' +
           QByteArray::number(qlonglong(change.tv_sec)) + ':' +
           QByteArray::number(qlonglong(change.tv_nsec)) + ':' +
           QByteArray::number(qlonglong(st.st_size));
}

static bool matches(const QByteArray &path, const QByteArray &expected)
{
    struct stat st;
    return lstat(path.constData(), &st) == 0 && S_ISREG(st.st_mode) &&
           st.st_nlink == 1 && st.st_size > 0 && generation(st) == expected;
}

static bool activeDirectory(int pinned, const QByteArray &path)
{
    struct stat original, current;
    return fstat(pinned, &original) == 0 && lstat(path.constData(), &current) == 0 &&
           S_ISDIR(current.st_mode) && current.st_dev == original.st_dev &&
           current.st_ino == original.st_ino;
}

// The parent has already synced the staged file and recorded the pending
// stock notification. Only this process can rename it while holding Qt's locks.
int publishPage(const QByteArray &page, const QByteArray &directory)
{
    char buffer[512];
    if (!std::fgets(buffer, sizeof(buffer), stdin))
        return std::feof(stdin) ? 0 : 1;
    const QByteArray line(buffer);
    if (!line.endsWith('\n'))
        return 2;
    const auto fields = line.chopped(1).split(' ');
    if (fields.size() != 3 || !fields[0].startsWith(".weft-page-") ||
        fields[0].size() != 23)
        return 2;
    for (const char c : fields[0].sliced(11)) {
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')))
            return 2;
    }
    const auto target = page + ".rm";
    int dir = open(".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (dir < 0)
        return 1;
    int status = 1;
    if (!activeDirectory(dir, directory) || !matches(target, fields[1]) || !matches(fields[0], fields[2])) {
        std::puts("STALE");
        status = 75;
    } else if (rename(fields[0].constData(), target.constData()) == 0 && fsync(dir) == 0 &&
               activeDirectory(dir, directory)) {
        status = std::puts("SAVED") < 0 ? 1 : 0;
    }
    close(dir);
    return status;
}
