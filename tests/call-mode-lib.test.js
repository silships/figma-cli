import { describe, it } from 'node:test';
import assert from 'node:assert';
import { WAKE, UNDO, isGarbage, maybeDesign, looksSimple, matchFileTab } from '../src/call/lib.mjs';

describe('call mode: wake word', () => {
  for (const t of ['Figma, add a button', 'Hey Figma add a card', 'Okay figma, make it blue', 'Vigma, add text', 'So. Figma, add two circles', 'Fichma, mach die Buttons grün', 'Fishma, use the shad ken variables', 'Fichmer, mach die Bittons grün', 'FIMA, wechsel mal zur Datei', 'Okay, Figma, add 3 cards', 'Pigma add a pricing section'])
    it(`wakes on "${t}"`, () => assert.ok(WAKE.test(t)));
  for (const t of ['We built it in Figma last week', 'Today we want to design something', 'I love figma', 'Fischmarkt am Samstag', 'Firma Müller ruft an', 'Vitamin C hilft'])
    it(`stays asleep on "${t}"`, () => assert.ok(!WAKE.test(t)));
});

describe('call mode: undo', () => {
  for (const t of ['Undo that.', 'undo', 'Figma, undo that', 'Please undo it', 'Mach das rückgängig', 'Bitte rückgängig', 'Undo that please'])
    it(`undo: "${t}"`, () => assert.ok(UNDO.test(t)));
  for (const t of ['Undo the color change on the second card', 'We should undo the old branding next year', 'make the undo button red'])
    it(`not a plain undo: "${t}"`, () => assert.ok(!UNDO.test(t)));
});

describe('call mode: whisper garbage', () => {
  it('drops repeated syllables', () => assert.ok(isGarbage('ke '.repeat(40))));
  it('keeps normal sentences', () => assert.ok(!isGarbage('Can you please create four new variations for speaker one with different colors')));
  it('keeps short lines', () => assert.ok(!isGarbage('no no no')));
});

describe('call mode: pre-filter', () => {
  for (const t of ['Hmm, they should be grün.', 'Mach mal fünf Kreise.', 'Die Karte soll weiß sein.', "Let's fade them in one after another.",
    'Make the button bigger.', 'Please add the shadcn variables.', 'Erstelle einen Footer.', 'Can we try 3 columns?', 'Pop them in please'])
    it(`may be design: "${t}"`, () => assert.ok(maybeDesign(t)));
  for (const t of ['Hi Anna, good to see you.', 'How was your weekend?', 'Can you hear me okay?', 'Haha yes that was funny.', 'Wie geht es dir?'])
    it(`small talk: "${t}"`, () => assert.ok(!maybeDesign(t)));
  it('passes a continuation of an unfinished request', () =>
    assert.ok(maybeDesign('for speaker one please', ['Hey, can you please create'])));
  it('does not pass after a finished sentence', () =>
    assert.ok(!maybeDesign('sounds good', ['Can you please create a card.'])));
});

describe('call mode: simple vs complex (wake word path)', () => {
  for (const t of ['add five red rectangles', 'make it blue', 'delete the circles'])
    it(`simple: "${t}"`, () => assert.ok(looksSimple(t)));
  for (const t of ['four new variations of speaker one', 'design a landing page for Spoke', 'fade them in one after another', 'add a footer'])
    it(`complex: "${t}"`, () => assert.ok(!looksSimple(t)));
});

describe('call mode: switch file by name', () => {
  const pages = [
    { id: 'a', title: 'CLI-Test – Figma', url: 'https://www.figma.com/design/KEY1/CLI-Test?node-id=0-1' },
    { id: 'b', title: 'AI Jam - Harry – Figma', url: 'https://www.figma.com/design/KEY2/AI-Jam---Harry' },
    { id: 'c', title: 'New Tab', url: 'chrome://newtab/' },
  ];
  it('finds the file named in the sentence', () => assert.strictEqual(matchFileTab('No, I want you to work in the cli-test file', pages).key, 'KEY1'));
  it('works with spoken spacing', () => assert.strictEqual(matchFileTab('switch to the AI Jam Harry file', pages).key, 'KEY2'));
  it('needs a switch word', () => assert.strictEqual(matchFileTab('the CLI test went well', pages), null));
  it('ignores unknown names', () => assert.strictEqual(matchFileTab('open the Marketing file', pages), null));
  it('ignores non-Figma tabs', () => assert.strictEqual(matchFileTab('open the new tab file', pages), null));
});

import { isWipeAll } from '../src/call/lib.mjs';
describe('call mode: vague wipe is blocked', () => {
  for (const t of ['Clear the whole canvas, let\'s start over.', 'Delete everything.', 'Lösch alles.', 'Mach die ganze Seite leer.', 'Remove all of it please', 'Let\'s start over.'])
    it(`blocks "${t}"`, () => assert.ok(isWipeAll(t)));
  for (const t of ['Delete the buttons.', 'Delete all the variations you created.', 'Remove all red rectangles.', 'Lösch alle Kreise.', 'Delete what you just made.', 'Make all buttons blue.', 'Add a page title.'])
    it(`allows "${t}"`, () => assert.ok(!isWipeAll(t)));
});

import { langOf } from '../src/call/lib.mjs';
describe('call mode: answer language', () => {
  for (const t of ['Mach einen gelben Kreis.', 'Und jetzt einen blauen Text mit Hallo.', 'Lösch die Buttons.', 'Erstelle zwei Karten', 'Bitte rückgängig', 'Leg die Karte ganz nach vorne.', 'Setz den Kreis nach links.'])
    it(`de: "${t}"`, () => assert.strictEqual(langOf(t), 'de'));
  for (const t of ['Now add a red square next to it.', 'Make the button bigger.', 'Add a dialog.', 'Delete the buttons.', 'Create four pricing cards for a gym called Lift.', 'Move the card to the front.', 'Put the logo on the left.', 'Swap the button in the card to the hover variant.'])
    it(`en: "${t}"`, () => assert.strictEqual(langOf(t), 'en'));
});

import { isClearCommand } from '../src/call/lib.mjs';
describe('call mode: fast path skips the classifier', () => {
  for (const t of ['Add three red rectangles.', 'Hmm, make them blue.', 'Mach noch zwei gelbe Kreise daneben.', 'Please add a headline that says Welcome.',
    "Let's make the button bigger.", 'Can you delete the dots?', 'Lösch die Buttons.', 'Und jetzt mach das Quadrat größer.'])
    it(`fast: "${t}"`, () => assert.ok(isClearCommand(t)));
  for (const t of ['Make sure you join the call on time.', 'Add me on LinkedIn.', 'How about we add three red rectangles?', 'Hi Anna, good to see you.',
    'I think we should make a decision soon.', 'Can you hear me?', 'We made the cards last week.'])
    it(`classifier: "${t}"`, () => assert.ok(!isClearCommand(t)));
});

describe('call mode: layer commands', () => {
  for (const t of ['Hide the bio layer.', 'Lock the card.', 'Group the three buttons.', 'Versteck die Ebene Bio.', 'Unlock the header please'])
    it(`fast: "${t}"`, () => { assert.ok(isClearCommand(t)); assert.ok(maybeDesign(t)); });
  for (const t of ["Let's lock it in.", 'Show me your screen.', 'Lock in the date for Friday.', 'I will hide from my boss.'])
    it(`classifier: "${t}"`, () => assert.ok(!isClearCommand(t)));
});

describe('call mode: file names with numbers', () => {
  const pages = [
    { type: 'page', title: 'Call Test Two – Figma', url: 'https://www.figma.com/design/yFi2/x', id: 'a' },
    { type: 'page', title: 'CLI-Test – Figma', url: 'https://www.figma.com/design/x4y/x', id: 'b' },
  ];
  for (const t of ["Let's switch to the Call Test 2 file.", 'Wechsel mal in die Datei Call Test Two.', 'Wechsel in die Datei Call Test zwei'])
    it(`"${t}" -> Call Test Two`, () => assert.strictEqual(matchFileTab(t, pages)?.name, 'Call Test Two'));
  it('"go back to the CLI test file" -> CLI-Test', () => assert.strictEqual(matchFileTab('Okay, go back to the CLI test file.', pages)?.name, 'CLI-Test'));
  it('no switch without a file name', () => assert.strictEqual(matchFileTab('I opened a file yesterday that was really slow.', pages), null));
});

import { parseNewFile, parseOpenFile, parseRenameFile } from '../src/call/lib.mjs';
describe('call mode: create a new file', () => {
  const cases = [
    ['Create a new file', ''],
    ['Figma, create a new file.', ''],
    ['Make a new file called Pricing Page', 'Pricing Page'],
    ["Let's create a new file named Onboarding Flow.", 'Onboarding Flow'],
    ['Create new file "Call Test Four"', 'Call Test Four'],
    ['New file called Moodboard', 'Moodboard'],
    ['Erstell eine neue Datei', ''],
    ['Erstelle eine neue Datei namens Preisseite.', 'Preisseite'],
    ['Leg mal eine neue Datei mit dem Namen Call Test Vier an', 'Call Test Vier'],
  ];
  for (const [t, name] of cases) it(`"${t}" -> "${name}"`, () => assert.deepStrictEqual(parseNewFile(t), { name }));
  for (const t of ['We should create a new file structure next quarter', 'I opened a new file yesterday', 'Add a new card to the file', 'Create a new button'])
    it(`not a new file: "${t}"`, () => assert.strictEqual(parseNewFile(t), null));
});

describe('call mode: open a file by name', () => {
  const cases = [
    ['Open the file CLI Experiments', 'CLI Experiments'],
    ['Figma, open CLI Experiments.', 'CLI Experiments'],
    ['Open the CLI Experiments file', 'CLI Experiments'],
    ['Can you open the file called Background Test?', 'Background Test'],
    ['Öffne die Datei CLI Experiments', 'CLI Experiments'],
    ['Figma, öffne mal CLI Experiments', 'CLI Experiments'],
    ['Switch to the Call Test Four file', 'Call Test Four'],
    ['Go back to the file CLI Experiments.', 'CLI Experiments'],
    ['Wechsel mal zur Datei Call Test Vier', 'Call Test Vier'],
  ];
  for (const [t, name] of cases) it(`"${t}" -> "${name}"`, () => assert.deepStrictEqual(parseOpenFile(t), { name }));
  for (const t of ['Open it in a new tab later', 'We will open the meeting at nine', 'Open the menu on the card', 'I opened a file yesterday', 'Open a new file', 'Öffne mal CLI Experiments', 'Switch to dark mode', 'Go to the next page'])
    it(`not an open command: "${t}"`, () => assert.strictEqual(parseOpenFile(t), null));
});

it('parseNewFile accepts spoken tails like "and open it"', () => {
  assert.deepEqual(parseNewFile('Create a new file and open it.'), { name: '' });
  assert.deepEqual(parseNewFile('Figma, create a new file called Moodboard and open it'), { name: 'Moodboard' });
  assert.deepEqual(parseNewFile('Can you create a new file for me?'), { name: '' });
  assert.deepEqual(parseNewFile('Could you please make a new file called Pricing?'), { name: 'Pricing' });
  assert.deepEqual(parseNewFile('New file please'), { name: '' });
  assert.deepEqual(parseNewFile('Erstelle eine neue Datei und öffne sie'), { name: '' });
  assert.equal(parseNewFile('Create a new file for the onboarding flow'), null);
  assert.equal(parseNewFile('Create a new file structure'), null);
});

it('parseNewFile accepts "in Figma" and "call it <name>"', () => {
  assert.deepEqual(parseNewFile('Create a new file in Figma, call it AI hackathon'), { name: 'AI hackathon' });
  assert.deepEqual(parseNewFile('Create a new file in Figma called AI hackathon and then open it.'), { name: 'AI hackathon' });
  assert.deepEqual(parseNewFile('Make a new Figma file and name it Pricing'), { name: 'Pricing' });
  assert.deepEqual(parseNewFile('Create a new file, call it Moodboard, and open it'), { name: 'Moodboard' });
  assert.deepEqual(parseNewFile('Erstelle eine neue Datei in Figma und nenn sie Pricing'), { name: 'Pricing' });
  assert.equal(parseNewFile('Create a new file in Figma for the onboarding flow'), null);
});

it('parseRenameFile renames the file, not a layer', () => {
  assert.deepEqual(parseRenameFile('Rename the file to AI hackathon'), { name: 'AI hackathon' });
  assert.deepEqual(parseRenameFile('Rename the file to AI hackathon (286 ms)'.replace(/ \(.*\)$/, '')), { name: 'AI hackathon' });
  assert.deepEqual(parseRenameFile('Figma, rename this file to "Pricing v2"'), { name: 'Pricing v2' });
  assert.deepEqual(parseRenameFile('Can you rename the file AI hackathon?'), { name: 'AI hackathon' });
  assert.deepEqual(parseRenameFile('Change the file name to Moodboard please'), { name: 'Moodboard' });
  assert.deepEqual(parseRenameFile('Call the file AI hackathon'), { name: 'AI hackathon' });
  assert.deepEqual(parseRenameFile('Name the file Onboarding'), { name: 'Onboarding' });
  assert.deepEqual(parseRenameFile('Benenne die Datei um in Pricing'), { name: 'Pricing' });
  assert.deepEqual(parseRenameFile('Nenn die Datei Pricing'), { name: 'Pricing' });
  assert.equal(parseRenameFile('Rename the button to Save'), null);
  assert.equal(parseRenameFile('Rename the frame to Header'), null);
  assert.equal(parseRenameFile('We should rename the file later'), null);
  assert.equal(parseRenameFile('Rename the file'), null);
});

import { looksBig } from '../src/call/lib.mjs';
it('rebuilding a website by URL uses the big model', () => {
  assert.ok(looksBig('Open the URL from the text layer and recreate the design of this website'));
  assert.ok(looksBig('Recreate localhost 3211 in Figma'));
  assert.ok(looksBig('Rebuild stripe.com'));
  assert.ok(!looksBig('Make the button bigger'));
});

describe('spoken file names', () => {
  it('reads a name after "call it," with the comma speech recognition adds', () => {
    assert.deepStrictEqual(parseNewFile('Create a new file in Figma, call it, acme marketing site'), { name: 'Acme marketing site' });
    assert.deepStrictEqual(parseNewFile('create a new file, name it: Landing'), { name: 'Landing' });
  });
  it('never opens a file for "open the file" without a name', () => {
    assert.deepStrictEqual(parseOpenFile('Open the file'), { name: '', vague: true });
    assert.deepStrictEqual(parseOpenFile('Figma, open it'), { name: '', vague: true });
    assert.deepStrictEqual(parseOpenFile('open the file CLI Test'), { name: 'CLI Test' });
  });
});
