-- run the current cargo project
vim.keymap.set('n', '<leader>c', '<cmd>!cargo run<cr>', { buffer = true, desc = 'Cargo Run' })

-- judge the quest level this file belongs to: <home>/<level>/src/<file>.rs,
-- where a level's crate is the one with a BRIEF.md
vim.keymap.set('n', '<leader>q', function()
  local dir = vim.fs.dirname(vim.fs.dirname(vim.api.nvim_buf_get_name(0)))
  if not vim.uv.fs_stat(dir .. '/BRIEF.md') or vim.fn.executable('quest') == 0 then
    return vim.notify('not a quest level (or quest is not installed)', vim.log.levels.WARN)
  end
  vim.cmd.update()
  -- a plain shell command, like <leader>c: the verdict stays until Enter
  vim.cmd('!QUEST_HOME=' .. vim.fn.shellescape(vim.fs.dirname(dir), true)
    .. ' quest check ' .. vim.fn.shellescape(vim.fs.basename(dir), true))
end, { buffer = true, desc = 'Quest Check' })
