// whale-cursor — 大肥鱼指针：AI 的「假指针」。
// 全屏透明 layer-shell 覆盖层，画一只大肥鱼（默认皮肤 chubby）。
//
// - 位置：/tmp/whale-cursor.pos（逻辑坐标，两数 "x y"）是**目标**，窗口内做指数平滑（缓动，不瞬移）
// - 静置超过 idle_seconds → 渐隐到 idle_opacity（默认 0.20）；再动 → 渐显回 1.0
// - 配置：~/.config/whale-cursor.conf（ease_ms / idle_seconds / fade_seconds / idle_opacity / skin）
// - 点击穿透（Qt::WindowTransparentForInput），不抢系统指针、不抢焦点
// - 依赖：qt6-base qt6-svg layer-shell-qt（KDE Plasma 6 / Wayland）
#include <QApplication>
#include <QWidget>
#include <QPainter>
#include <QTimer>
#include <QFile>
#include <QFileInfo>
#include <QDir>
#include <QPixmap>
#include <QVector>
#include <QDir>
#include <QScreen>
#include <QWindow>
#include <QElapsedTimer>
#include <QSvgRenderer>
#include <QtMath>
#include <LayerShellQt/window.h>

// 内置兜底皮肤（与 core/skins/chubby.svg 相同）
static const char *kFallbackSvg = R"SVG(
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <path d="M18 34 C10 28 5 20 4 13 C12 15 18 21 21 28 Z" fill="#3B55E6" stroke="#FFFFFF" stroke-width="2.4" stroke-linejoin="round"/>
  <path d="M32 20 C36 10 44 8 48 10 C45 15 45 19 46 22 Z" fill="#3B55E6" stroke="#FFFFFF" stroke-width="2.4" stroke-linejoin="round"/>
  <ellipse cx="36" cy="35" rx="23" ry="18" fill="#4D6BFE" stroke="#FFFFFF" stroke-width="2.6"/>
  <path d="M16 40 C24 48 48 48 57 39 C48 53 24 53 16 40 Z" fill="#9DB6FF"/>
  <circle cx="46" cy="30" r="5" fill="#FFFFFF"/>
  <circle cx="47" cy="30.5" r="2.5" fill="#0B1F66"/>
  <circle cx="48" cy="29" r="0.9" fill="#FFFFFF"/>
  <ellipse cx="39" cy="38" rx="4" ry="2.4" fill="#FF9BC8" opacity="0.75"/>
  <path d="M53 38 q3 2 1 5" fill="none" stroke="#0B1F66" stroke-width="1.8" stroke-linecap="round"/>
  <circle cx="58" cy="17" r="2.4" fill="none" stroke="#BFD0FF" stroke-width="1.6"/>
  <circle cx="54" cy="9" r="1.6" fill="none" stroke="#BFD0FF" stroke-width="1.4"/>
</svg>
)SVG";

static const char *kPosFile = "/tmp/whale-cursor.pos";

struct Cfg {
    double easeMs = 90.0;         // 缓动时间常数（毫秒）
    double idleSeconds = 3.0;     // 多久不动开始渐隐
    double fadeSeconds = 0.8;     // 渐隐/复显过渡时长
    double hideSeconds = 1800.0;  // 多久不动完全隐藏（0 不透明度）
    double idleOpacity = 0.20;    // 静置时的不透明度
    double frameMs = 50.0;        // 动图皮肤：每帧时长（毫秒）
    QString skin;                 // 皮肤：.svg 文件 或 目录（里面按文件名排序的 *.png 帧）
};

static QString defaultSkinPath() {
    return QDir::homePath() + "/.local/share/whale-cursor/skins/chubby.svg";
}

static Cfg loadCfg() {
    Cfg c;
    c.skin = defaultSkinPath();
    QFile f(QDir::homePath() + "/.config/whale-cursor.conf");
    if (!f.open(QIODevice::ReadOnly)) return c;
    for (const QByteArray &raw : f.readAll().split('\n')) {
        QString line = QString::fromUtf8(raw).trimmed();
        if (line.isEmpty() || line.startsWith('#')) continue;
        int eq = line.indexOf('=');
        if (eq < 0) continue;
        QString k = line.left(eq).trimmed();
        QString v = line.mid(eq + 1);
        int h = v.indexOf('#');
        if (h >= 0 && !v.trimmed().startsWith('#')) v = v.left(h);
        v = v.trimmed();
        if (k == "skin") { if (!v.isEmpty()) c.skin = v; continue; }
        if (k == "frame_ms") { c.frameMs = qMax(10.0, v.toDouble()); continue; }
        bool ok = false; double d = v.toDouble(&ok);
        if (!ok) continue;
        if (k == "ease_ms") c.easeMs = d;
        else if (k == "idle_seconds") c.idleSeconds = d;
        else if (k == "hide_seconds") c.hideSeconds = d;
        else if (k == "fade_seconds") c.fadeSeconds = d;
        else if (k == "idle_opacity") c.idleOpacity = d;
    }
    return c;
}

static bool readPos(int &x, int &y) {
    QFile f(QString::fromLatin1(kPosFile));
    if (!f.open(QIODevice::ReadOnly)) return false;
    auto parts = QString::fromUtf8(f.readAll()).trimmed().split(' ');
    if (parts.size() < 2) return false;
    x = parts[0].toInt();
    y = parts[1].toInt();
    return true;
}

class CursorWin : public QWidget {
public:
    Cfg cfg;
    double curX = 0, curY = 0;      // 当前（缓动后的）位置
    int tgtX = 0, tgtY = 0;         // 目标位置
    double opacity = 1.0;
    qint64 lastActiveMs = 0;
    bool inited = false;
    QSvgRenderer *renderer = nullptr;
    QVector<QPixmap> frames;      // 动图皮肤（目录皮肤）：按文件名排序的帧
    int frameIdx = 0;

    CursorWin() {
        setWindowFlags(Qt::FramelessWindowHint | Qt::Tool);
        setAttribute(Qt::WA_TranslucentBackground);
        setAttribute(Qt::WA_TransparentForMouseEvents);
        setAttribute(Qt::WA_ShowWithoutActivating);
        setWindowFlag(Qt::WindowTransparentForInput, true);
        cfg = loadCfg();

        // 皮肤可以是目录（*.png 帧序列，动图）或 .svg 单帧
        if (QFileInfo(cfg.skin).isDir()) {
            const QStringList pngs = QDir(cfg.skin).entryList(QStringList() << "*.png",
                                                              QDir::Files, QDir::Name);
            for (const QString &n : pngs) {
                QPixmap pm(QDir(cfg.skin).filePath(n));
                if (!pm.isNull()) frames.append(pm);
            }
        }
        if (frames.isEmpty()) {
            QByteArray svg(kFallbackSvg);
            QFile f(cfg.skin);
            if (f.open(QIODevice::ReadOnly)) {
                QByteArray fromFile = f.readAll();
                if (fromFile.contains("<svg")) svg = fromFile;   // .svg 皮肤
            }
            renderer = new QSvgRenderer(svg, this);
        }
    }
protected:
    void paintEvent(QPaintEvent *) override {
        QPainter p(this);
        p.setRenderHint(QPainter::Antialiasing);
        p.setOpacity(qBound(0.0, opacity, 1.0));
        if (!frames.isEmpty()) {
            p.setRenderHint(QPainter::SmoothPixmapTransform);
            p.drawPixmap(QRectF(curX, curY, 48, 48), frames.at(frameIdx % frames.size()),
                         QRectF(frames.at(frameIdx % frames.size()).rect()));
        } else if (renderer) {
            renderer->render(&p, QRectF(curX, curY, 48, 48));
        }
    }
};

int main(int argc, char **argv) {
    QApplication app(argc, argv);
    QScreen *s = QGuiApplication::primaryScreen();
    const QSize sz = s ? s->geometry().size() : QSize(2048, 1280);

    CursorWin w;
    w.resize(sz);
    w.winId();
    QWindow *wh = w.windowHandle();
    auto *lw = LayerShellQt::Window::get(wh);
    if (lw) {
        lw->setScreen(s);
        lw->setLayer(LayerShellQt::Window::LayerOverlay);
        lw->setAnchors(LayerShellQt::Window::Anchors(LayerShellQt::Window::AnchorTop
                                                   | LayerShellQt::Window::AnchorLeft));
        lw->setMargins(QMargins(0, 0, 0, 0));
        lw->setExclusiveZone(-1);
        lw->setKeyboardInteractivity(LayerShellQt::Window::KeyboardInteractivityNone);
    }
    w.show();

    QElapsedTimer clock; clock.start();
    qint64 lastTick = 0;

    QTimer t;
    QObject::connect(&t, &QTimer::timeout, [&] {
        qint64 now = clock.elapsed();
        double dt = (lastTick == 0) ? 0.016 : qBound(0.001, (now - lastTick) / 1000.0, 0.1);
        lastTick = now;

        int x = 0, y = 0;
        if (readPos(x, y)) {
            if (!w.inited) {                     // 首次：直接落位
                w.curX = x; w.curY = y; w.tgtX = x; w.tgtY = y;
                w.lastActiveMs = now; w.inited = true;
            } else if (x != w.tgtX || y != w.tgtY) {
                w.tgtX = x; w.tgtY = y; w.lastActiveMs = now;
            }
        }

        // 缓动：指数平滑 k = 1 - e^(-dt/tau)
        double tau = qMax(0.005, w.cfg.easeMs / 1000.0);
        double k = 1.0 - qExp(-dt / tau);
        w.curX += (w.tgtX - w.curX) * k;
        w.curY += (w.tgtY - w.curY) * k;

        // 渐隐 / 渐显
        double idleMs = now - w.lastActiveMs;
        double wantOp = 1.0;
        if (w.cfg.hideSeconds > 0 && idleMs > w.cfg.hideSeconds * 1000.0)
            wantOp = 0.0;                                  // 长时间不动 → 完全隐藏
        else if (idleMs > w.cfg.idleSeconds * 1000.0)
            wantOp = w.cfg.idleOpacity;
        double tf = qMax(0.01, w.cfg.fadeSeconds);
        w.opacity += (wantOp - w.opacity) * (1.0 - qExp(-dt / tf));

        if (!w.frames.isEmpty()) {          // 动图皮肤：按 frameMs 逐帧
            w.frameIdx = int(now / qMax(10.0, w.cfg.frameMs)) % w.frames.size();
        }
        w.update();
    });
    t.start(16);
    return app.exec();
}
