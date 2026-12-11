/**
 * Búsqueda que ignora las tildes.
 *
 * POR QUE: el buscador del menú pregunta al servidor, y la consulta era
 * `{ $regex: search, $options: 'i' }`. La "i" ignora mayúsculas, pero no las
 * tildes: escribir "camara" no encontraba "CÁMARA" ni "CÁMARA NIÑO".
 *
 * Mongo sí tiene cotejamientos que ignoran tildes (`collation` con
 * `strength: 1`), pero una búsqueda por `$regex` NO los usa, así que no sirven
 * aquí. La vía que funciona sobre los datos tal como están es construir la
 * expresión regular de forma que cada vocal acepte también sus versiones
 * acentuadas.
 *
 * Orden de los pasos, que importa:
 *   1. quitar las tildes de lo que escribió la persona,
 *   2. escapar lo que la expresión regular interpretaría como sintaxis
 *      (un paréntesis suelto la rompería y tumbaría la petición),
 *   3. abrir cada letra a sus variantes.
 */

const EQUIVALENTES = {
    a: 'aáàäâã',
    e: 'eéèëê',
    i: 'iíìïî',
    o: 'oóòöôõ',
    u: 'uúùüû',
    n: 'nñ',
    c: 'cç',
};

const regexFlexible = (texto) =>
    String(texto || '')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/[aeiounc]/gi, (letra) => `[${EQUIVALENTES[letra.toLowerCase()]}]`);

module.exports = { regexFlexible };
