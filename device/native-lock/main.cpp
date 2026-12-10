#include <QCoreApplication>
#include <QLockFile>
#include <QUuid>

#include <cerrno>
#include <cstdio>
#include <unistd.h>

int publishPage(const QByteArray &page, const QByteArray &directory);

static int lockError(const QLockFile &lock)
{
    if (lock.error() == QLockFile::LockFailedError) {
        std::puts("BUSY!!");
        return 75;
    }
    std::fputs("Could not acquire the native notebook lock\n", stderr);
    return 1;
}

int main(int argc, char **argv)
{
    QCoreApplication app(argc, argv);
    const auto args = app.arguments();
    const bool publish = args.size() == 5;
    if ((!publish && args.size() != 3) || args.at(2) != QStringLiteral("--with-library-lock"))
        return 2;
    const auto id = QUuid::fromString(args.at(1));
    if (id.isNull() || id.toString(QUuid::WithoutBraces) != args.at(1))
        return 2;

    if (publish) {
        const auto page = QUuid::fromString(args.at(3));
        if (page.isNull() || page.toString(QUuid::WithoutBraces) != args.at(3) ||
            !args.at(4).startsWith(QLatin1Char('/')) ||
            !args.at(4).endsWith(QLatin1Char('/') + args.at(1)))
            return 2;
    }

    QLockFile entry(QStringLiteral("/tmp/") + args.at(1) + QStringLiteral(".lock"));
    QLockFile library(QStringLiteral("/tmp/library-enumeration.lock"));
    entry.setStaleLockTime(0);
    library.setStaleLockTime(0);
    if (!entry.tryLock(0))
        return lockError(entry);
    if (!library.tryLock(0))
        return lockError(library);
    if (std::puts(publish ? "WRITE2" : "LOCKED") < 0 || std::fflush(stdout) != 0)
        return 1;

    if (publish)
        return publishPage(args.at(3).toLatin1(), args.at(4).toLocal8Bit());

    char buffer[32];
    ssize_t count;
    do {
        count = read(STDIN_FILENO, buffer, sizeof(buffer));
    } while (count > 0 || (count < 0 && errno == EINTR));
    return count == 0 ? 0 : 1;
}
