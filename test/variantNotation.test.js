import { describe, it, expect } from 'vitest';
import { detectAll } from '../src/detect/engine.js';
import { maskPartial } from '../src/core/deidentify.js';

const found = (text, type) => detectAll(text).filter((c) => c.type === type).map((c) => c.originalText);

describe('기호를 바꿔 쓴 이메일', () => {
  it.each([
    'lee.dana[at]mail[dot]com',
    'lee_dana(at)mail.co.kr',
    'lee dot dana (at) mail dot co dot kr',
    'LEE [AT] MAIL [DOT] ORG',
  ])('%s 전체를 이메일로 찾는다', (value) => {
    expect(found(`회신은 ${value} 으로 주십시오.`, 'EMAIL')).toEqual([value]);
  });

  it('쉼표로 이어진 주소를 각각 찾고 뒤의 조사는 넣지 않는다', () => {
    expect(found('a1(at)mail.com, b2[at]mail[dot]kr로 보냄', 'EMAIL')).toEqual(['a1(at)mail.com', 'b2[at]mail[dot]kr']);
  });

  it('일반 이메일은 지금처럼 한 번만 찾는다', () => {
    expect(found('이메일: dana@mail.co.kr.', 'EMAIL')).toEqual(['dana@mail.co.kr']);
  });

  it.each([
    'We met at example dot com yesterday',
    '배열 arr[at] 값과 max(at) 함수',
    '단가 (at) 3.50 달러',
    'lee(at)mail',
    'lee[at]\nmail.com',
  ])('이메일 구조가 아니면 찾지 않는다: %j', (text) => {
    expect(found(text, 'EMAIL')).toEqual([]);
  });

  it('긴 문자열에서도 느려지지 않는다', () => {
    const start = performance.now();
    detectAll(`${'a dot '.repeat(20000)} ${'x'.repeat(20000)}`);
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it('부분 마스킹은 아이디를 가리고 도메인을 남긴다', () => {
    expect(maskPartial('EMAIL', 'example[at]mail[dot]com')).toBe('ex*****[at]mail[dot]com');
    expect(maskPartial('EMAIL', 'lee dana (AT) mail.com')).toBe('le****** (AT) mail.com');
  });
});

describe('한글로 읽은 주민등록번호', () => {
  it.each([
    ['팔오공삼일이 다시 이삼사오육칠팔', 'RRN'],
    ['팔오영삼일이 이삼사오육칠팔', 'RRN'],
    ['팔오공삼일이-이삼사오육칠팔', 'RRN'],
    ['팔오공삼일이 다시 육삼사오육칠팔', 'FOREIGNER_NO'],
  ])('%s → %s', (value, type) => {
    expect(found(`확인 번호는 ${value}입니다.`, type)).toEqual([value]);
  });

  it.each([
    '팔오일삼일이 다시 이삼사오육칠팔', // 13월
    '팔오공이삼일 다시 이삼사오육칠팔', // 2월 31일
    '공일공 구팔칠육 오사삼이', // 전화번호
    '일이삼사오육칠팔구공일이삼',
  ])('날짜가 맞지 않거나 자릿수가 다르면 찾지 않는다: %s', (text) => {
    expect([...found(text, 'RRN'), ...found(text, 'FOREIGNER_NO')]).toEqual([]);
  });

  it('부분 마스킹은 앞 6자리만 남긴다', () => {
    expect(maskPartial('RRN', '팔오공삼일이 다시 이삼사오육칠팔')).not.toMatch(/이삼사오육칠팔/);
  });
});
