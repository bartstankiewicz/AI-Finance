"""add irs discount and forward curves to trades

Revision ID: e2a6c8f4d151
Revises: d7f3b9a1e402
Create Date: 2026-12-27 12:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'e2a6c8f4d151'
down_revision: Union[str, Sequence[str], None] = 'd7f3b9a1e402'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.add_column('Trades', sa.Column('discount_curve', sa.Text(), nullable=True))
    op.add_column('Trades', sa.Column('forward_curve', sa.Text(), nullable=True))


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column('Trades', 'forward_curve')
    op.drop_column('Trades', 'discount_curve')
