#!/bin/bash
set -e

PKG_NAME="spruthub2wb"
PKG_VER="1.0.0"
BUILD_DIR="build_deb"

rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/DEBIAN"
mkdir -p "$BUILD_DIR/usr/lib/$PKG_NAME"
mkdir -p "$BUILD_DIR/etc"
mkdir -p "$BUILD_DIR/usr/share/wb-mqtt-confed/schemas"
mkdir -p "$BUILD_DIR/lib/systemd/system"

# Копируем исходники и ставим npm-зависимости внутрь пакета
cp src/index.js src/package.json "$BUILD_DIR/usr/lib/$PKG_NAME/"
cd "$BUILD_DIR/usr/lib/$PKG_NAME"
npm install --production --no-audit --no-fund
cd - > /dev/null

# Конфиги, схема WB и systemd
cp config/spruthub2wb.conf "$BUILD_DIR/etc/"
cp config/spruthub2wb.schema.json "$BUILD_DIR/usr/share/wb-mqtt-confed/schemas/"
cp systemd/spruthub2wb.service "$BUILD_DIR/lib/systemd/system/"

# Файл control для dpkg с указанием автора и репозитория
cat <<EOF > "$BUILD_DIR/DEBIAN/control"
Package: $PKG_NAME
Version: $PKG_VER
Section: misc
Priority: optional
Architecture: all
Depends: nodejs, mosquitto
Maintainer: Дмитрий Батюшин (@red_ik) <admin@batyushin.ru>
Homepage: https://github.com/Batyushin/spruthub2wb
Description: Wiren Board MQTT integration for Sprut.hub accessories
 Auto-discovers Sprut.hub accessories via MQTT and exposes selected devices
 in Wiren Board UI with Russian titles and transliterated MQTT topics.
EOF

# Помечаем конфиг как conffile (чтобы не затирался при обновлении)
echo "/etc/spruthub2wb.conf" > "$BUILD_DIR/DEBIAN/conffiles"

# postinst: запускаем сервис и обновляем схемы wb-mqtt-confed
cat <<'EOF' > "$BUILD_DIR/DEBIAN/postinst"
#!/bin/sh
set -e
systemctl daemon-reload
systemctl enable spruthub2wb.service
systemctl restart spruthub2wb.service || true
systemctl restart wb-mqtt-confed.service || true
EOF
chmod 755 "$BUILD_DIR/DEBIAN/postinst"

# prerm: останавливаем сервис при удалении
cat <<'EOF' > "$BUILD_DIR/DEBIAN/prerm"
#!/bin/sh
set -e
systemctl stop spruthub2wb.service || true
systemctl disable spruthub2wb.service || true
EOF
chmod 755 "$BUILD_DIR/DEBIAN/prerm"

# postrm: очищаем схему в UI и удаляем retained-топики /devices/sh_* при purge
cat <<'EOF' > "$BUILD_DIR/DEBIAN/postrm"
#!/bin/sh
set -e
systemctl daemon-reload
systemctl restart wb-mqtt-confed.service || true

if [ "$1" = "purge" ] && command -v mosquitto_sub >/dev/null 2>&1; then
    timeout 2 mosquitto_sub -h 127.0.0.1 -t '/devices/sh_+/#' -v 2>/dev/null | cut -d' ' -f1 | sort -u | while read -r topic; do
        [ -n "$topic" ] && mosquitto_pub -h 127.0.0.1 -t "$topic" -n -r
    done
fi
EOF
chmod 755 "$BUILD_DIR/DEBIAN/postrm"

dpkg-deb --build "$BUILD_DIR" "${PKG_NAME}_${PKG_VER}_all.deb"
rm -rf "$BUILD_DIR"

echo "Готово! Собран пакет: ${PKG_NAME}_${PKG_VER}_all.deb"
