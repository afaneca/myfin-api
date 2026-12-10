import { describe, expect, test } from 'vitest';
import TagService from '../../src/services/tagService.js';
import { mockedPrisma } from './prisma.mock.js';

describe('tagService', () => {
  test('getAllTagsForUser should filter by username and select attributes', async () => {
    const userId = 1n;
    const selectAttributes = { name: true };
    mockedPrisma.tags.findMany.mockResolvedValue([
      { tag_id: 1, description: 'test', name: 'test', users_user_id: userId },
      { tag_id: 2, description: 'test2', name: 'test2', users_user_id: userId },
    ]);
    const tags = await TagService.getAllTagsForUser(userId, selectAttributes, mockedPrisma);

    expect(mockedPrisma.tags.findMany).toHaveBeenCalledWith({
      where: { users_user_id: userId },
      select: selectAttributes,
    });
    expect(tags.length).toBe(2);
  });

  test('createTag should create a new tag with expected attributes', async () => {
    const tag = {
      name: 'test',
      description: 'description',
      users_user_id: 1,
    };

    mockedPrisma.tags.create.mockResolvedValue(tag);
    await TagService.createTag(tag, mockedPrisma);

    // Verify the exact data passed to create
    expect(mockedPrisma.tags.create).toHaveBeenCalledWith({
      data: { ...tag },
    });
  });
});

describe('tagService.deleteTag', () => {
  test("rejects another user's tag before unlinking it from any transaction", async () => {
    mockedPrisma.tags.findFirst.mockResolvedValue(null);

    await expect(TagService.deleteTag(2n, 7n, mockedPrisma)).rejects.toMatchObject({ code: 401 });
    expect(mockedPrisma.tags.findFirst).toHaveBeenCalledWith({
      where: { tag_id: 7n, users_user_id: 2n },
      select: { tag_id: true },
    });
    expect(mockedPrisma.transaction_has_tags.deleteMany).not.toHaveBeenCalled();
    expect(mockedPrisma.tags.delete).not.toHaveBeenCalled();
  });

  test('unlinks and deletes an owned tag', async () => {
    mockedPrisma.tags.findFirst.mockResolvedValue({ tag_id: 7n } as never);

    await TagService.deleteTag(1n, 7n, mockedPrisma);
    expect(mockedPrisma.transaction_has_tags.deleteMany).toHaveBeenCalledWith({
      where: { tags_tag_id: 7n },
    });
    expect(mockedPrisma.tags.delete).toHaveBeenCalledWith({
      where: { users_user_id: 1n, tag_id: 7n },
    });
  });
});
