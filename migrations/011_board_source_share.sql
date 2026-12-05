UPDATE board_capacity_limit
   SET boards = 16, notes = 512, bytes = 524288
 WHERE kind = 'source';
