# Сортировщик строительных материалов MatCheck

Классификатор обучается на наименованиях и кодах подклассов. Он использует символьные и словесные TF‑IDF-признаки, логистическую регрессию и порог автоматического присвоения. На этапе исполнения достаточно CPU и локального артефакта. Справочник и CSV в `examples/` вымышлены.

## Запуск на компьютере

На Linux или macOS с Python 3.12 запустите команды из корня репозитория.

```bash
cd tools/material-sorter
python3.12 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-test.txt

python -m sorter.train --directory examples/directory.json --csv examples/catalog.csv \
  --threshold 0.4 --output artifacts/demo.joblib
SORTER_MODEL_PATH=artifacts/demo.joblib python -m uvicorn sorter.api:app \
  --host 127.0.0.1 --port 8080 --no-access-log
```

В PowerShell используйте `py -3.12 -m venv .venv` и `.\.venv\Scripts\Activate.ps1`. Перед `python -m uvicorn` задайте `$env:SORTER_MODEL_PATH = 'artifacts/demo.joblib'`. В командах с `curl` можно использовать `curl.exe`.

Проверки выполните из второго терминала в `tools/material-sorter`.

```bash
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/readyz
curl -fsS http://127.0.0.1:8080/v1/classify \
  -H 'Content-Type: application/json' --data-binary @examples/request.json
```

Порог `0.4` предназначен для демонстрации на 60 размеченных строках. Для своих данных передайте JSON с объектом `directory` и UTF‑8 CSV с заголовками `name,subclassCode`. Поля с запятыми заключите в кавычки. Скрипт проверяет справочник и точное совпадение кодов, объединяет одинаковые нормализованные названия с той же меткой и останавливается при конфликте меток. Известные выключенные подклассы пропускаются со счётчиком в отчёте.

Для обучения на данных заказчика укажите свои пути.

```bash
python -m sorter.train --directory directory.json --csv nomenclature.csv \
  --target-accuracy 0.95 --min-accepted 30 --output artifacts/candidate.joblib
```

Если на выборке подбора порога не набирается 30 принятых строк с заданной наблюдаемой точностью, порог остаётся `null`. Тогда пригодные к оценке строки возвращаются как `low_confidence` с вероятностями. `/readyz` показывает порог и действующие подклассы без обучающих данных. Сохраняйте SHA-256 артефакта из `model.version` и исходный JSON справочника вместе с отчётом. Загружайте `.joblib` из доверенной сборки, так как десериализация этого формата может исполнять код. Словарь признаков может содержать фрагменты наименований.

## Docker на CPU

Соберите и запустите образ из `tools/material-sorter`.

```bash
docker build -t matcheck-material-sorter:demo .
mkdir -p artifacts
docker run --rm --network none --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$PWD/examples,dst=/examples,readonly" \
  --mount "type=bind,src=$PWD/artifacts,dst=/models" \
  matcheck-material-sorter:demo python -m sorter.train \
  --directory /examples/directory.json --csv /examples/catalog.csv \
  --threshold 0.4 --output /models/model.joblib
docker run --rm --user "$(id -u):$(id -g)" -p 127.0.0.1:8080:8080 \
  --mount "type=bind,src=$PWD/artifacts,dst=/models,readonly" matcheck-material-sorter:demo
```

Для интеграции оставьте сервис во внутренней сети Compose и дайте пользователю контейнера право читать файл модели. По умолчанию в образе используется UID `10001`. Сборка скачивает зависимости, а обученный сервис работает автономно. Переобучайте в том же образе и на той же архитектуре CPU, что и обслуживающий контейнер.

## HTTP-контракт

- `GET /healthz` проверяет процесс. `GET /readyz` возвращает загруженную версию, порог и коды без данных. Загрузка модели происходит при старте.
- `POST /v1/classify` принимает до 500 строк, до 64 ячеек на строку и до 4096 символов в имени или ячейке. OpenAPI доступен по `/docs`.
- Валидный пакет получает по одному элементу на каждый `rowKey` в исходном порядке. Дубликаты `rowKey` и ошибки схемы дают `422`. При несовпадении `directoryVersion` сервис отвечает `409` с тем же конвертом и `error`/`model_error` для всех строк. В конверте указан фактический артефакт сервиса и запрошенная версия справочника.
- `classified` содержит выбранный подкласс, его действующий класс и все остальные вероятности в `alternatives`. У `low_confidence` оба кода равны `null`, а первая вероятная гипотеза входит в `alternatives`. Пустые и служебные строки дают `unclassified`. При неизвестной вероятности поле равно `null`, а список альтернатив пуст.
- При наличии `name` берётся он. Для сырых ячеек сервис ищет колонку имени, затем проверяет, осталась ли одна текстовая ячейка после исключения служебных колонок, чисел и единиц. Неоднозначные и явно составные строки возвращаются с `below_threshold` и `confidence: null`. Поле `unit` принимается по контракту. В обучающем CSV признак единицы измерения отсутствует.

## Проверка и сравнение

```bash
python -m unittest discover -s tests -v
python -m sorter.benchmark --directory examples/directory.json --csv examples/catalog.csv \
  --threshold 0.4 --report artifacts/demo-report.json
```

Для реальных данных используйте одинаковые `--seed`, `--target-accuracy` и `--min-accepted` у всех кандидатов. По умолчанию разбиение, обучение, калибровка и подбор порога происходят локально. Параметры `--batch-size` и `--repeats` управляют замером прогретого вызова классификатора внутри процесса. HTTP и очередь включайте в отдельный замер на целевой машине.

```bash
python -m sorter.benchmark --directory directory.json --csv nomenclature.csv \
  --export-split artifacts/comparison
python -m sorter.benchmark --directory directory.json --csv nomenclature.csv \
  --predictions artifacts/predictions.json --report artifacts/challenger-report.json
```

Перед вторым вызовом обучите сравниваемый классификатор на `comparison/train.csv` и получите исходные вероятности для `comparison/score.csv` без применения порога. Сохраните их в объекте `probabilities` по ключам `rowKey` или запишите `null` при отсутствии оценки. Каждый вектор должен содержать все коды из `comparison/manifest.json` и иметь сумму 1. Также нужны `model` с именем и версией кандидата и `splitHash` из манифеста. Опционально укажите `batchTimings` (массив объектов с `rows` и `ms`), `trainingSeconds`, `peakRssMiB` и `costPer1000` (объект с `amount`, `currency` и `basis`). При сравнении используйте одинаковую обработку текста из `sorter.input_text`, одинаковый размер пакета и один поток CPU для локальных моделей. Тестовые метки берутся из исходного CSV внутри скрипта.

Отчёт включает точность по подклассу и классу, macro-F1, покрытие и точность принятых строк, доверительный интервал, log loss, Brier и ECE, поддержку каждого подкласса, задержку и стоимость. Для базового запуска стоимость в JSON отражает плату за API при запуске на своём CPU. Результаты на примере проверяют работу программы. Качество на строительной номенклатуре проверяется по данным заказчика.

Схема внедрения и сравнительный анализ приведены в [отчёте по сортировщику](../../docs/MATERIAL_SORTER.md).
