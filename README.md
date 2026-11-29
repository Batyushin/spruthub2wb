# spruthub2wb

Интеграция **Sprut.hub → Wiren Board** в виде нативного системного пакета (`.deb`) с настройкой через веб-интерфейс контроллера.

- **Автор:** Дмитрий Батюшин ([@red_ik](https://t.me/red_ik))
- **Блог:** [Исходники моей жизни (batyushin.ru)](https://batyushin.ru)
- **Репозиторий:** https://github.com/Batyushin/spruthub2wb

## Возможности

- Автоматическое обнаружение базового топика `Sprut.hub-*` и всех доступных аксессуаров в MQTT-брокере.
- Нативная страница настроек в веб-интерфейсе Wiren Board (**Настройки → Конфигурационные файлы → Интеграция Sprut.hub (spruthub2wb)**) с выбором нужных устройств галочками.
- Русские названия устройств и контролов в интерфейсе Wiren Board.
- Транслитерация системных топиков (`/devices/sh_<имя>_<id>/controls/<контрол>_<id>`) для удобного использования в `wb-rules` и Node-RED.
- Двусторонняя синхронизация состояний и команд (`/set`).

## Сборка и установка на Wiren Board

```bash
git clone [https://github.com/Batyushin/spruthub2wb.git](https://github.com/Batyushin/spruthub2wb.git)
cd spruthub2wb
chmod +x build.sh
./build.sh
dpkg -i spruthub2wb_1.0.0_all.deb

