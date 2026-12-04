import re
import unicodedata

from .schema import Reason, Row

DIMENSION_SEPARATOR = re.compile(r"(?<=\d)\s*[хx×]\s*(?=\d)")
MATERIAL_HEADER = re.compile(
    r"^(?:наименование|номенклатура|название|описание)\s*"
    r"(?:\(?\s*(?:товар\w*|материал\w*|продукци\w*|позици\w*|издели\w*|работ\w*|услуг\w*)|$)"
)
OTHER_HEADER = re.compile(
    r"(?:^(?:код|артикул|штрихкод|единиц\w*|ед\b|количество|кол[ .-]?во|сумма|цена|"
    r"стоимость|ндс|ставка|номер|№|n п/п|итого|всего|примечани\w*|комментари\w*|"
    r"поставщик|производитель|грузополучатель|покупатель|страна|гост|окпд|тн вэд|дата)\b"
    r"|\b(?:поставщика|производителя|грузополучателя|покупателя|страны)\b)"
)
NON_MATERIAL = re.compile(
    r"(?:(?:итого|всего)(?: к оплате| по документу| по накладной)?|"
    r"в том числе ндс|в т\.ч\. ндс|ндс|сумма(?: к оплате)?|"
    r"наименование(?: товара| материала)?|продолжение|прочерк)\s*[:.]?"
    r"(?:\s*\d[\d\s,.]*(?:₸|₽|руб\.?|тенге|%)?)?"
)
UNIT = re.compile(r"(?:шт|упак|уп|компл|комплект|пог\.?\s?м|м[²³23]?|кг|г|т|л|рулон|руб|р)\.?")
MULTIPLE = re.compile(r";|\s+\+\s+|\r?\n[ \t]*(?:[•–-]\s|\d+[.)]\s)")


def normalize(text: str) -> str:
    text = unicodedata.normalize("NFC", text).casefold().replace("ё", "е").replace("\u00ad", "")
    return DIMENSION_SEPARATOR.sub("х", " ".join(text.split()))


def prepare_name(value: str) -> tuple[str | None, Reason | None]:
    name = normalize(value)
    if NON_MATERIAL.fullmatch(name):
        return None, "not_a_material"
    if not any(character.isalpha() for character in name):
        return None, "below_threshold"
    if sum(any(character.isalpha() for character in part) for part in MULTIPLE.split(value)) > 1:
        return None, "below_threshold"
    return name, None


def resolve_row(row: Row) -> tuple[str | None, Reason | None]:
    if row.name and normalize(row.name):
        return prepare_name(row.name)

    named_values: dict[str, str] = {}
    fallback_values: dict[str, str] = {}
    saw_name_header = False
    saw_value = False
    saw_summary = False
    for cell in sorted(row.cells, key=lambda item: (item.index, item.column or "", item.value)):
        header = normalize(cell.column or "")
        value = normalize(cell.value)
        saw_value |= bool(value)
        if OTHER_HEADER.search(header):
            continue
        if MATERIAL_HEADER.match(header):
            saw_name_header = True
            if value:
                named_values[value] = cell.value
        elif NON_MATERIAL.fullmatch(value):
            saw_summary = True
        elif any(character.isalpha() for character in value) and not UNIT.fullmatch(value):
            fallback_values[value] = cell.value

    if saw_summary and not saw_name_header:
        return None, "not_a_material"
    candidates = named_values if saw_name_header else fallback_values
    if len(candidates) == 1:
        return prepare_name(next(iter(candidates.values())))
    if len(candidates) > 1:
        return None, "below_threshold"
    if saw_name_header or not saw_value:
        return None, "empty_input"
    return None, "below_threshold"
