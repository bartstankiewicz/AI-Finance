"""add futures fields to trades

Revision ID: c4e8a2f6b913
Revises: 9b3d7e1a5c28
Create Date: 2026-12-14 12:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'c4e8a2f6b913'
down_revision: Union[str, Sequence[str], None] = '9b3d7e1a5c28'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.add_column('Trades', sa.Column('expiry_date', sa.Date(), nullable=True))
    op.add_column('Trades', sa.Column('dividend_yield', sa.Numeric(), nullable=True))


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column('Trades', 'dividend_yield')
    op.drop_column('Trades', 'expiry_date')
