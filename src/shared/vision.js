/**
 * @file src/shared/vision.js
 * @module shared/vision
 * @purpose The words the model is given about the pictures: a data URL is not a wall of
 *          characters — it is a picture.
 *
 *   The house already knows how to give a picture to a model: a data URL in the text of a
 *   tool or of a message is cut out of it, and the payload goes into the request as what
 *   it is — as an image, as a file, as a text. The model **sees** it, and the request does
 *   not grow by the size of the picture.
 *
 *   But the model has to know that. Without the words below it treats a data URL as
 *   noise: it is a very long line of letters that means nothing to it.
 *
 *   So the house gives the model three rules:
 *
 *   1. a data URL is a **picture**, and it is already seen — do not read it as text and
 *      do not try to decode it;
 *   2. to **look** at a picture of the project, ask for its bytes as a data URL — the
 *      command `ai-image b64 <path>` does it, and the answer of any tool that holds such
 *      a URL is seen the same way;
 *   3. the attachment is **not always needed**: when the picture is already on the disk,
 *      the data URL of that file is enough — the model sees it without the user attaching
 *      anything.
 *
 *   The file is the same in every package of the house: when it changes, it changes
 *   everywhere.
 *
 * @depends none
 * @usedBy server/agent, roles/index, agent/subagent
 * @exports VISION_INSTRUCTIONS, VISION_NOTE
 * @ai.tags vision, images, instructions
 * @ai.hint pure
 */

/**
 * The note that replaces a data URL in the text.
 *
 * The house cuts the payload out of the text and leaves this note in its place. The model
 * reads the note and knows: the picture is here, it is already seen, and its bytes are not
 * in the text.
 */
export const VISION_NOTE = '[picture attached: the image is above this text, in the request as an image]';

/**
 * The words of дома о картинках.
 *
 * @type {string}
 * @exports
 */
export const VISION_INSTRUCTIONS = [
    'A data URL (`data:image/png;base64,…`) in your input is not text: it is a picture, '
    + 'and you can see it — it is already attached to this message as an image. Do not read '
    + 'it as letters, do not try to decode it, and do not copy it into your answer.',
    'To look at a picture of the project, ask for its bytes as a data URL: run '
    + '`ai-image b64 <path>` (or call the tool that gives the bytes of the file). The answer '
    + 'is a data URL, and you will see the picture.',
    'The user does not have to attach a picture for you to see it: if the picture is on the '
    + 'disk, its data URL is enough. So look at the project first, and ask for the bytes only '
    + 'of the pictures that matter for the task.',
].join('\n');
