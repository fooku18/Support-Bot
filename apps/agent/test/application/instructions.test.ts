import { describe, expect, it } from 'vitest';
import { nativeInstructions } from '../../src/application/instructions.js';

const staging = { maxSteps: 12, timeoutMs: 120000 };
const text = nativeInstructions(staging);

describe('built-in instructions', () => {
  it('decides the kind of reply before investigating, routing first when another team owns the topic', () => {
    for (const reply of ['an answer', 'a route', 'works as intended', 'a diagnosis', 'a decline'])
      expect(text).toContain(reply);
    expect(text).toMatch(/closest ownership record before code or metrics/);
    expect(text).toMatch(/the route is the reply/);
  });

  it('tests the premise and rival explanations and counts one monitoring system as one source', () => {
    expect(text).toMatch(/reporter's premise/);
    expect(text).toMatch(/rival explanations/);
    expect(text).toMatch(/One monitoring system counts as one source/);
    expect(text).toMatch(/confirm customer impact with independent evidence/);
  });

  it('follows leads to their end and has a completion criterion', () => {
    expect(text).toContain('read the Slack messages, tickets and pages the thread links');
    expect(text).toMatch(/Take each lead to its end/);
    expect(text).toMatch(/The investigation is done when you can state the bottom line/);
  });

  it('asks only for what no tool or thread can supply', () => {
    expect(text).toMatch(/Ask one focused question only when/);
  });

  it('names owners from ownership records, not authorship', () => {
    expect(text).toMatch(/ownership record as evidence; authorship shows who touched the code/);
  });

  it('opens with the bottom line, stays short and keeps customer data out', () => {
    expect(text).toContain('web facts come from web search or fetch results, cited by URL');
    expect(text).toMatch(/Open with the bottom line/);
    expect(text).toMatch(/about 250 words/);
    expect(text).toMatch(
      /customers' names, email or IP addresses and customer or order IDs stay out/,
    );
  });

  it('points at the chart tool instead of carrying the chart format', () => {
    expect(text).toContain('load the chart tool');
    expect(text).not.toContain('"categories"');
  });

  it('stays compact because it is sent on every step', () => {
    expect(nativeInstructions(staging, { explore: true }).length).toBeLessThanOrEqual(5000);
  });
});

describe('run budget', () => {
  it('states the step and time limits the run is executed with', () => {
    expect(text).toContain('at most 12 steps and 120 seconds');
    expect(nativeInstructions({ maxSteps: 40, timeoutMs: 600000 })).toContain(
      'at most 40 steps and 600 seconds',
    );
  });

  it('says the last step allows no tool calls', () => {
    expect(text).toContain('the last step allows no tool calls');
  });
});
