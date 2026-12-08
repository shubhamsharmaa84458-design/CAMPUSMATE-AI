import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSyllabusSubjects,
  parseSyllabusText,
  selectSyllabusSubjects,
} from './syllabus-parser.js';

test('groups each course code with its own individually split unit topics', () => {
  const subjects = parseSyllabusText(`
    CS101 - Programming Fundamentals
    Unit I: Introduction to Programming
    Variables, data types, operators
    1. Control statements
    if statements, loops, switch
    CS102 - Data Structures
    Unit I: Arrays, linked lists
    Trees; graphs
  `);

  assert.equal(subjects.length, 2);
  assert.equal(subjects[0].name, 'Programming Fundamentals');
  assert.equal(subjects[0].code, 'CS101');
  assert.deepEqual(subjects[0].topics.map(({ name }) => name), [
    'Introduction to Programming',
    'Variables',
    'data types',
    'operators',
    'Control statements',
    'if statements',
    'loops',
    'switch',
  ]);
  assert.equal(subjects[1].name, 'Data Structures');
  assert.deepEqual(subjects[1].topics.map(({ name }) => name), [
    'Arrays',
    'linked lists',
    'Trees',
    'graphs',
  ]);
});

test('uses explicit subject labels and keeps following topics under that subject', () => {
  const subjects = parseSyllabusText(`
    SUBJECT: Computer Science
    UNIT 1: Programming basics
    Variables, data types, operators
    SUBJECT: Mathematics
    CHAPTER 1: Algebra
    Matrices; determinants
  `);

  assert.equal(subjects.length, 2);
  assert.deepEqual(subjects.map(({ name }) => name), ['Computer Science', 'Mathematics']);
  assert.deepEqual(subjects[0].topics.map(({ name }) => name), [
    'Programming basics',
    'Variables',
    'data types',
    'operators',
  ]);
  assert.deepEqual(subjects[1].topics.map(({ name }) => name), [
    'Algebra',
    'Matrices',
    'determinants',
  ]);
});

test('normalizes AI output without turning a subject name into a topic', () => {
  const subjects = normalizeSyllabusSubjects([
    {
      name: 'Operating Systems',
      code: 'CS204',
      topics: ['Unit I: Processes, threads; scheduling', '2. Memory management'],
    },
    { name: 'Semester', topics: ['unrelated metadata'] },
  ]);

  assert.equal(subjects.length, 1);
  assert.deepEqual(subjects[0].topics.map(({ name }) => name), [
    'Processes',
    'threads',
    'scheduling',
    'Memory management',
  ]);
  assert.ok(!subjects[0].topics.some(({ name }) => name === subjects[0].name));
});

test('prefers code-grouped syllabus structure over inconsistent AI grouping', () => {
  const syllabus = `
    CSE201: Database Management Systems
    Unit I: Relational model, SQL
    CSE202: Computer Networks
    Unit I: Network layers, routing
  `;
  const subjects = selectSyllabusSubjects(syllabus, [
    { name: 'All subjects combined', topics: ['all topics in one entry'] },
  ]);

  assert.deepEqual(subjects.map(({ name }) => name), [
    'Database Management Systems',
    'Computer Networks',
  ]);
});

test('handles course codes and unit headings extracted into separate table cells', () => {
  const subjects = parseSyllabusText(`
    CS 301
    Computer Networks
    UNIT-I
    Network models, protocols
    TCP/IP, routing
    (CS302)
    Operating Systems
    Unit 1
    Processes, threads
  `);

  assert.deepEqual(subjects.map(({ name, code }) => [name, code]), [
    ['Computer Networks', 'CS 301'],
    ['Operating Systems', 'CS302'],
  ]);
  assert.deepEqual(subjects[0].topics.map(({ name }) => name), [
    'Network models',
    'protocols',
    'TCP/IP',
    'routing',
  ]);
  assert.deepEqual(subjects[1].topics.map(({ name }) => name), [
    'Processes',
    'threads',
  ]);
});

test('does not guess each unstructured syllabus line is a separate subject', () => {
  assert.deepEqual(parseSyllabusText(`
    General course information
    Introduction to the course
    Learning objectives
    First topic, second topic, third topic
  `), []);
});

test('splits numbered and sentence-separated topics while excluding syllabus metadata', () => {
  const subjects = parseSyllabusText(`
    CS401 - Algorithms
    Unit I: Complexity analysis, asymptotic notation.
    1. Control statements
    University guidelines
    Credits: 4
    Page 1
    Assessment: Internal marks 30
    Sorting methods; searching methods
  `);

  assert.equal(subjects.length, 1);
  assert.deepEqual(subjects[0].topics.map(({ name }) => name), [
    'Complexity analysis',
    'asymptotic notation',
    'Control statements',
    'Sorting methods',
    'searching methods',
  ]);
});

test('splits unit headings and topic lists when PDF extraction flattens them onto one line', () => {
  const subjects = parseSyllabusText(
    'CSE410 - Algorithm Design Unit I: Greedy method, dynamic programming. Unit II: Graph algorithms, shortest paths.'
  );

  assert.equal(subjects.length, 1);
  assert.deepEqual(subjects[0].topics.map(({ name }) => name), [
    'Greedy method',
    'dynamic programming',
    'Graph algorithms',
    'shortest paths',
  ]);
});
